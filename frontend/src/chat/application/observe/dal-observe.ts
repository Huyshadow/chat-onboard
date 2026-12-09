// Harness only (CHAT_OBSERVE=1 / ?observe=1): what the chat process can see of its storage. `perf.sample {dal_q: {depth, oldest_ms}}` once a
// second is the DAL writer queue (writes waiting, the one in flight included, and the wait of the oldest); the collector merges it into the
// device's last sample like `receive_p95`. `apply.batch {n_msgs, store_ms, queue_depth}` is one page of incoming updates (or a pull's states)
// as the store applied it. Neither carries a message body.
import type { ReactObserver } from '@shared/observe/event';

export interface DalProbeDeps {
  observe: ReactObserver;
  /** The writer queue's depth and oldest wait; undefined for a store with no queue to read. */
  stats(): { depth: number; oldest_ms: number } | undefined;
  /** The session's timer (`schedule`); returns a cancel. */
  setTimer(fn: () => void, ms: number): () => void;
}

export const DAL_SAMPLE_MS = 1000;

export function createDalProbe(d: DalProbeDeps): { start(): void; stop(): void } {
  let cancel: (() => void) | null = null;
  let running = false;
  const arm = () => {
    cancel = d.setTimer(tick, DAL_SAMPLE_MS);
  };
  const tick = () => {
    if (!running) return;
    try {
      const stats = d.stats();
      if (stats) d.observe.emit('perf.sample', { dal_q: { depth: stats.depth, oldest_ms: stats.oldest_ms } });
    } catch {
      // A store that is closing cannot be read; observing never breaks what it watches.
    }
    arm();
  };
  return {
    start() {
      if (running) return;
      running = true;
      arm();
    },
    stop() {
      running = false;
      cancel?.();
      cancel = null;
    },
  };
}

export interface ApplyObserveDeps {
  observe: ReactObserver;
  now(): number;
  queueDepth?(): number;
}

/** Runs `work` (a store apply) and reports it once it succeeded; the result and a failure pass through untouched. */
export async function observeApply<T>(d: ApplyObserveDeps, nMsgs: number, work: () => Promise<T>): Promise<T> {
  const began = d.now();
  const result = await work();
  d.observe.emit('apply.batch', { n_msgs: nMsgs, store_ms: d.now() - began, queue_depth: d.queueDepth?.() ?? 0 });
  return result;
}
