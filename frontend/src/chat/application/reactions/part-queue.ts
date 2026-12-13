import type { ReactPartName, ReactPartRef } from '@shared/domain/chat-domain';
import { noopObserver, type ReactObserver } from '@shared/observe/event';
import { MAX_REACT_PART_BYTES, reactPartLocalPath } from '@shared/react-part-path';
import { checkPart } from './part-check';
import type { ReactPartFiles } from './react-part-files';
import type { ReactionCache } from './reaction-cache';

// The download queue of the react catalogue (react asset sync): a part the page wants (the catalogue's `want`) is fetched here,
// a few at a time, wanted keys first (low jobs, a prefetch, leave one slot free for them), each one checked against the catalogue's sha256 / size before it is kept.
// A part already on disk under that sha256 is not fetched again. Failed jobs wait and retry (1 s, 2 s, ... up to 60 s);
// offline, nothing starts until `onOnline` fires. Events are `react.*` log lines (docs/observability.md).

export type PartPriority = 'high' | 'low';

export interface PartQueueLog {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
}

export interface PartQueueDeps {
  /** GET /media/<id>, at most `maxBytes` read (a longer body rejects the read, or comes back over `ref.bytes` and is `too_big`). */
  fetch(mediaId: string, maxBytes: number): Promise<Uint8Array>;
  files: ReactPartFiles;
  store: Pick<ReactionCache, 'setReactPart'>;
  online(): boolean;
  /** `cb` is called each time the connection comes back; returns the unsubscribe. */
  onOnline(cb: () => void): () => void;
  log: PartQueueLog;
  /** Where the same events go for the collector / live page / Loki (the log line carries the level; the event does not). Default: `noopObserver`. */
  observe?: ReactObserver;
  /** Downloads at once (default 3). */
  concurrency?: number;
  /** The wait before retry number `attempt` (1-based; default 1 s * 2^(attempt - 1), at most 60 s). */
  backoffMs?: (attempt: number) => number;
  /** A part's file was saved and recorded on its row. */
  onSaved(reactKey: string): void;
}

export interface PartQueue {
  enqueue(reactKey: string, rev: number, part: ReactPartName, ref: ReactPartRef, priority: PartPriority): void;
  /** Runs this react's queued jobs before the others of the same priority (a pill on screen needs it now). */
  front(reactKey: string): void;
  /** Resolves when nothing is running and nothing can start now (a queue that is offline or waiting to retry counts as settled). */
  settled(): Promise<void>;
  stop(): void;
}

export const DEFAULT_PART_CONCURRENCY = 3;
export const defaultBackoffMs = (attempt: number): number => Math.min(60_000, 1000 * 2 ** Math.max(0, attempt - 1));

interface Job {
  id: string;
  reactKey: string;
  rev: number;
  part: ReactPartName;
  ref: ReactPartRef;
  priority: PartPriority;
  seq: number;
  /** Failures so far. */
  attempts: number;
  state: 'ready' | 'running' | 'waiting';
  retry?: ReturnType<typeof setTimeout>;
}

class Rejected extends Error {
  constructor(readonly reason: 'size' | 'sha256' | 'format') {
    super(`react part rejected: ${reason}`);
  }
}

/** The HTTP status and retryability of a failed fetch (the reacts client's `ReactsError`), without importing the adapter. */
function failureOf(err: unknown): { status: number | null; retryable: boolean } {
  const e = err as { status?: unknown; retryable?: unknown } | null;
  return {
    status: typeof e?.status === 'number' ? e.status : null,
    retryable: typeof e?.retryable === 'boolean' ? e.retryable : true,
  };
}

export function createPartQueue(deps: PartQueueDeps): PartQueue {
  const observe = deps.observe ?? noopObserver;
  /** One event: a log line at `level` and the same name and fields to the observer. */
  const emit = (level: 'debug' | 'info' | 'warn', event: string, fields: Record<string, unknown>): void => {
    deps.log[level](event, fields);
    observe.emit(event, fields);
  };
  const concurrency = Math.max(1, deps.concurrency ?? DEFAULT_PART_CONCURRENCY);
  // Low jobs (a prefetch) fill all but one slot, so a part the page wants now never waits behind them.
  const lowSlots = Math.max(1, concurrency - 1);
  const backoff = deps.backoffMs ?? defaultBackoffMs;
  const jobs = new Map<string, Job>();
  const fronted = new Map<string, number>();
  let seq = 0;
  let running = 0;
  let paused = false;
  let stopped = false;
  let pumpScheduled = false;
  let waiters: (() => void)[] = [];

  const pending = (): number => jobs.size;
  const ready = (): Job[] => [...jobs.values()].filter((j) => j.state === 'ready');
  const runningLow = (): number => [...jobs.values()].filter((j) => j.state === 'running' && j.priority === 'low').length;
  const settledNow = (): boolean => running === 0 && !pumpScheduled && (paused || ready().length === 0);

  function notify(): void {
    if (!settledNow()) return;
    const done = waiters;
    waiters = [];
    for (const w of done) w();
  }

  const ids = (j: Job) => ({ key: j.reactKey, rev: j.rev, part: j.part, media_id: j.ref.mediaId, sha256: j.ref.sha256.slice(0, 12) });

  /** Highest priority first, then the fronted keys (latest `front` first), then first in, first out. */
  const before = (a: Job, b: Job): number =>
    (a.priority === b.priority ? 0 : a.priority === 'high' ? -1 : 1)
    || (fronted.get(b.reactKey) ?? 0) - (fronted.get(a.reactKey) ?? 0)
    || a.seq - b.seq;

  function schedulePump(): void {
    if (pumpScheduled || stopped) return;
    pumpScheduled = true;
    // One tick: a synchronous batch of enqueue / front calls is ordered before the first job starts.
    queueMicrotask(() => {
      pumpScheduled = false;
      pump();
    });
  }

  function pump(): void {
    if (stopped) return;
    if (!deps.online()) {
      if (!paused && pending() > 0) {
        paused = true;
        emit('info', 'react.queue_paused', { pending: pending() });
      }
      notify();
      return;
    }
    if (paused) {
      paused = false;
      emit('info', 'react.queue_resumed', { pending: pending() });
    }
    while (running < concurrency) {
      const next = ready().sort(before)[0];
      // Sorted high first: a low job at the head means no high job is ready, and the free slot stays free.
      if (!next || (next.priority === 'low' && runningLow() >= lowSlots)) break;
      next.state = 'running';
      running++;
      void run(next);
    }
    notify();
  }

  async function perform(job: Job): Promise<void> {
    const started = Date.now();
    const { reactKey, rev, part, ref } = job;
    let localPath: string;
    let skippedGet = false;
    let bytes = ref.bytes;
    if (await deps.files.has(ref.sha256)) {
      // Known sha256 (another react or an earlier session saved it): no GET.
      skippedGet = true;
      localPath = reactPartLocalPath(ref.sha256);
    } else {
      // One byte over the catalogue's size: a longer body reaches `checkPart` as too_big instead of looking like a network error.
      const body = await deps.fetch(ref.mediaId, Math.min(ref.bytes, MAX_REACT_PART_BYTES) + 1);
      const verdict = checkPart(part, ref, body);
      if (verdict !== 'ok') {
        const reason = verdict === 'too_big' ? 'size' : verdict;
        emit('warn', 'react.part_rejected', { ...ids(job), reason, bytes: body.byteLength });
        throw new Rejected(reason);
      }
      bytes = body.byteLength;
      localPath = await deps.files.save(ref.sha256, body);
    }
    const recorded = await deps.store.setReactPart(reactKey, rev, part, localPath);
    if (stopped) return;
    if (!recorded) {
      // The react moved to a newer rev (or is gone) while this was downloading: the file is kept (a later rev may reuse it), the row is not touched.
      emit('debug', 'react.part_stale', { key: reactKey, rev, part });
      return;
    }
    emit('debug', 'react.part_saved', { ...ids(job), bytes, ms: Date.now() - started, skipped_get: skippedGet });
    deps.onSaved(reactKey);
  }

  async function run(job: Job): Promise<void> {
    try {
      await perform(job);
      jobs.delete(job.id);
    } catch (err) {
      if (stopped) {
        jobs.delete(job.id);
      } else if (!(err instanceof Rejected) && !deps.online()) {
        // The connection dropped under it: not the part's fault. It goes back in line and the queue pauses.
        job.state = 'ready';
      } else {
        fail(job, err);
      }
    } finally {
      running--;
      if (!stopped) pump();
    }
  }

  function fail(job: Job, err: unknown): void {
    job.attempts++;
    const { status, retryable } = failureOf(err);
    const retries = err instanceof Rejected || retryable;
    if (!(err instanceof Rejected)) {
      const retryMs = retries ? backoff(job.attempts) : null;
      const fields = { ...ids(job), status, attempt: job.attempts, retry_ms: retryMs };
      // First tries are routine (a flaky link); a part that keeps failing is worth a warning.
      if (job.attempts > 3) emit('warn', 'react.part_failed', fields);
      else emit('info', 'react.part_failed', fields);
    }
    if (retries) {
      job.state = 'waiting';
      job.retry = setTimeout(() => {
        delete job.retry;
        job.state = 'ready';
        schedulePump();
      }, backoff(job.attempts));
    } else {
      // A 4xx will not change by asking again; the next sync (or a pill needing it) enqueues the part anew.
      jobs.delete(job.id);
    }
  }

  const offUnsubscribe = deps.onOnline(() => {
    schedulePump();
  });

  return {
    enqueue(reactKey, rev, part, ref, priority) {
      if (stopped) return;
      const id = `${reactKey}@${rev}/${part}`;
      const known = jobs.get(id);
      if (known) {
        // The same job again: only a higher priority changes anything.
        if (priority === 'high' && known.priority === 'low') known.priority = 'high';
        return;
      }
      // An older rev of this part that has not started is pointless now.
      for (const old of jobs.values()) {
        if (old.reactKey === reactKey && old.part === part && old.rev < rev && old.state !== 'running') {
          if (old.retry) clearTimeout(old.retry);
          jobs.delete(old.id);
        }
      }
      jobs.set(id, { id, reactKey, rev, part, ref, priority, seq: ++seq, attempts: 0, state: 'ready' });
      schedulePump();
    },

    front(reactKey) {
      fronted.set(reactKey, ++seq);
      schedulePump();
    },

    settled() {
      return settledNow() ? Promise.resolve() : new Promise<void>((resolve) => waiters.push(resolve));
    },

    stop() {
      stopped = true;
      offUnsubscribe();
      for (const j of jobs.values()) if (j.retry) clearTimeout(j.retry);
      jobs.clear();
      const done = waiters;
      waiters = [];
      for (const w of done) w();
    },
  };
}
