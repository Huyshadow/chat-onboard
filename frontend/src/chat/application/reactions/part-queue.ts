import type { ReactPartName, ReactPartRef } from '@shared/domain/chat-domain';
import { noopObserver, type ReactObserver } from '@shared/observe/event';
import { MAX_REACT_PART_BYTES, reactPartLocalPath } from '@shared/react-part-path';
import { checkPart } from './part-check';
import type { ReactPartFiles } from './react-part-files';
import type { ReactionCache } from './reaction-cache';

// The download queue of the react catalogue (react asset sync): a part the page wants (the catalogue's `want`) is fetched here,
// a few at a time, wanted keys first (low jobs, a prefetch, leave two slots free for them: a long press wants effect and activate at once), each one checked against the catalogue's sha256 / size before it is kept.
// A part already on disk under that sha256 is not fetched again, and two jobs of the same sha256 share one GET. Failures (spec diagram 3): a network error, 5xx, 408 or timeout
// retries after a random share of 1 s, 2 s, ... up to 60 s, and the 5th failure drops the part for a 5 min cooldown; a 429 / 503 with
// Retry-After pauses the whole queue that long (a part's first 3 pauses use no try, each later one uses one); another 4xx or bad bytes block the part until its rev changes (or a
// restart). Asked for while cooling down or blocked, nothing is sent. Offline, nothing starts until `onOnline` fires.
// Events are `react.*` log lines (docs/observability.md).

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
  /** Downloads at once (default 8). */
  concurrency?: number;
  /** The longest wait before retry number `attempt` (1-based; default 1 s * 2^(attempt - 1), at most 60 s); the wait is a random share of it. */
  backoffMs?: (attempt: number) => number;
  /** In [0, 1): the jitter of the retry waits, the cooldown and a Retry-After pause (default Math.random). */
  random?: () => number;
  /** A part's file was saved and recorded on its row (`localPath` is what the row now holds). */
  onSaved(reactKey: string, rev: number, part: ReactPartName, localPath: string): void;
}

export interface PartQueue {
  enqueue(reactKey: string, rev: number, part: ReactPartName, ref: ReactPartRef, priority: PartPriority): void;
  /** Runs this react's queued jobs before the others of the same priority (a pill on screen needs it now). */
  front(reactKey: string): void;
  /** Resolves when nothing is running and nothing can start now (a queue that is offline or waiting to retry counts as settled). */
  settled(): Promise<void>;
  stop(): void;
}

/** Over a tunnel each GET waits a few hundred ms for its first byte, so more of them in flight keep the line busy. */
export const DEFAULT_PART_CONCURRENCY = 8;
/** Failures of one part before it is dropped for PART_COOLDOWN_MS. */
export const MAX_PART_TRIES = 5;
/** How long a part that failed MAX_PART_TRIES times is not asked for (x 0.8 to 1.2). */
export const PART_COOLDOWN_MS = 300_000;
/** Retry-After pauses one part gets without using a try; each later one counts as a failure (a server that always says "later" ends in the cooldown). */
export const FREE_RETRY_AFTER_PAUSES = 3;
/** A Retry-After longer than this (a broken server) pauses the queue this long. */
const RETRY_AFTER_MAX_MS = 600_000;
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
  /** Retry-After pauses so far. */
  pauses: number;
  state: 'ready' | 'running' | 'waiting';
  retry?: ReturnType<typeof setTimeout>;
}

class Rejected extends Error {
  constructor(readonly reason: 'size' | 'sha256' | 'format') {
    super(`react part rejected: ${reason}`);
  }
}

/** The HTTP status and retryability of a failed fetch (the reacts client's `ReactsError`), without importing the adapter. */
function failureOf(err: unknown): { status: number | null; retryable: boolean; retryAfterMs: number | null } {
  const e = err as { status?: unknown; retryable?: unknown; retryAfterMs?: unknown } | null;
  return {
    status: typeof e?.status === 'number' ? e.status : null,
    retryable: typeof e?.retryable === 'boolean' ? e.retryable : true,
    retryAfterMs: typeof e?.retryAfterMs === 'number' ? e.retryAfterMs : null,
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
  // Low jobs (a prefetch) fill all but two slots, so the parts the page wants now (a long press's effect and activate) start together.
  const lowSlots = Math.max(1, concurrency - 2);
  const backoff = deps.backoffMs ?? defaultBackoffMs;
  const random = deps.random ?? Math.random;
  const jobs = new Map<string, Job>();
  /** key@rev/part → until when it is not asked for (failed MAX_PART_TRIES times). */
  const cooldown = new Map<string, number>();
  /** key@rev/part that a 4xx or bad bytes ruled out for this rev. */
  const blocked = new Set<string>();
  /** A Retry-After: nothing starts until it ends. */
  let backoffTimer: ReturnType<typeof setTimeout> | null = null;
  const fronted = new Map<string, number>();
  /** sha256 → the download running for it (two reacts sharing a file fetch it once). */
  const inflight = new Map<string, Promise<{ localPath: string; bytes: number; fetched: boolean } | null>>();
  let seq = 0;
  let running = 0;
  let paused = false;
  let stopped = false;
  let pumpScheduled = false;
  let waiters: (() => void)[] = [];

  const pending = (): number => jobs.size;
  const ready = (): Job[] => [...jobs.values()].filter((j) => j.state === 'ready');
  const runningLow = (): number => [...jobs.values()].filter((j) => j.state === 'running' && j.priority === 'low').length;
  const settledNow = (): boolean => running === 0 && !pumpScheduled && (paused || backoffTimer !== null || ready().length === 0);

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
    if (backoffTimer !== null) {
      notify();
      return;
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

  /** The file of `job`'s sha256: already on disk (`fetched` false), or GET, checked and saved (null: stopped meanwhile). */
  async function obtain(job: Job): Promise<{ localPath: string; bytes: number; fetched: boolean } | null> {
    const { part, ref } = job;
    // Known sha256 (another react or an earlier session saved it): no GET.
    if (await deps.files.has(ref.sha256)) return { localPath: reactPartLocalPath(ref.sha256), bytes: ref.bytes, fetched: false };
    // One byte over the catalogue's size: a longer body reaches `checkPart` as too_big instead of looking like a network error.
    const body = await deps.fetch(ref.mediaId, Math.min(ref.bytes, MAX_REACT_PART_BYTES) + 1);
    if (stopped) return null;
    const verdict = checkPart(part, ref, body);
    if (verdict !== 'ok') {
      const reason = verdict === 'too_big' ? 'size' : verdict;
      emit('warn', 'react.part_rejected', { ...ids(job), reason, bytes: body.byteLength });
      throw new Rejected(reason);
    }
    return { localPath: await deps.files.save(ref.sha256, body), bytes: body.byteLength, fetched: true };
  }

  async function perform(job: Job): Promise<void> {
    const started = Date.now();
    const { reactKey, rev, part, ref } = job;
    // Another react's job already getting the same bytes: wait for it, no second GET.
    const shared = inflight.get(ref.sha256);
    let done: Awaited<ReturnType<typeof obtain>>;
    if (shared) {
      done = await shared;
    } else {
      const own = obtain(job);
      inflight.set(ref.sha256, own);
      try {
        done = await own;
      } finally {
        inflight.delete(ref.sha256);
      }
    }
    if (!done) return;
    const { localPath } = done;
    const skippedGet = shared !== undefined || !done.fetched;
    const bytes = shared ? ref.bytes : done.bytes;
    // Sign-out while the file was being saved: the file stays (cleanup or a later session reuses it), the row is not touched.
    if (stopped) return;
    const recorded = await deps.store.setReactPart(reactKey, rev, part, localPath);
    if (stopped) return;
    if (!recorded) {
      // The react moved to a newer rev (or is gone) while this was downloading: the file is kept (a later rev may reuse it), the row is not touched.
      emit('debug', 'react.part_stale', { key: reactKey, rev, part });
      return;
    }
    emit('debug', 'react.part_saved', { ...ids(job), bytes, ms: Date.now() - started, skipped_get: skippedGet });
    deps.onSaved(reactKey, rev, part, localPath);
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

  /** The MAX_PART_TRIES-th failure: the part is dropped for a cooldown. */
  function giveUp(job: Job, status: number | null): boolean {
    if (job.attempts < MAX_PART_TRIES) return false;
    const cooldownMs = Math.round(PART_COOLDOWN_MS * (0.8 + 0.4 * random()));
    emit('warn', 'react.part_failed', { ...ids(job), status, attempt: job.attempts, retry_ms: null, gave_up: true, cooldown_ms: cooldownMs });
    cooldown.set(job.id, Date.now() + cooldownMs);
    jobs.delete(job.id);
    return true;
  }

  function fail(job: Job, err: unknown): void {
    if (err instanceof Rejected) {
      // Bad bytes for this rev will not change by asking again (react.part_rejected is already out).
      blocked.add(job.id);
      jobs.delete(job.id);
      return;
    }
    const { status, retryable, retryAfterMs } = failureOf(err);
    if (retryable && retryAfterMs !== null) {
      // The server said when: the whole queue waits. The first few pauses keep the job's tries; later ones use one each.
      const waitMs = Math.round(Math.min(retryAfterMs, RETRY_AFTER_MAX_MS) * (1 + 0.2 * random()));
      emit('info', 'react.queue_backoff', { ...ids(job), status, wait_ms: waitMs });
      if (backoffTimer !== null) clearTimeout(backoffTimer);
      backoffTimer = setTimeout(() => {
        backoffTimer = null;
        schedulePump();
      }, waitMs);
      job.state = 'ready';
      if (++job.pauses <= FREE_RETRY_AFTER_PAUSES) return;
      job.attempts++;
      if (giveUp(job, status)) return;
      emit(job.attempts > 3 ? 'warn' : 'info', 'react.part_failed', { ...ids(job), status, attempt: job.attempts, retry_ms: waitMs });
      return;
    }
    job.attempts++;
    const fields = { ...ids(job), status, attempt: job.attempts };
    if (!retryable) {
      // A 4xx will not change by asking again: blocked until the rev changes.
      emit('info', 'react.part_failed', { ...fields, retry_ms: null });
      blocked.add(job.id);
      jobs.delete(job.id);
      return;
    }
    if (giveUp(job, status)) return;
    const retryMs = Math.round(backoff(job.attempts) * random());
    // First tries are routine (a flaky link); a part that keeps failing is worth a warning.
    emit(job.attempts > 3 ? 'warn' : 'info', 'react.part_failed', { ...fields, retry_ms: retryMs });
    job.state = 'waiting';
    job.retry = setTimeout(() => {
      delete job.retry;
      job.state = 'ready';
      schedulePump();
    }, retryMs);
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
      const skip = blocked.has(id) ? 'blocked' : (cooldown.get(id) ?? 0) > Date.now() ? 'cooldown' : null;
      if (skip) {
        emit('debug', 'react.part_skipped', { key: reactKey, rev, part, why: skip });
        return;
      }
      cooldown.delete(id);
      // An older rev of this part that has not started is pointless now.
      for (const old of jobs.values()) {
        if (old.reactKey === reactKey && old.part === part && old.rev < rev && old.state !== 'running') {
          if (old.retry) clearTimeout(old.retry);
          jobs.delete(old.id);
        }
      }
      jobs.set(id, { id, reactKey, rev, part, ref, priority, seq: ++seq, attempts: 0, pauses: 0, state: 'ready' });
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
      if (backoffTimer !== null) clearTimeout(backoffTimer);
      backoffTimer = null;
      jobs.clear();
      const done = waiters;
      waiters = [];
      for (const w of done) w();
    },
  };
}
