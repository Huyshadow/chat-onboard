/** Restart after a chat Worker crash: 1, 2, 5 s (spec §6.3 crash recovery, as the desktop's chat process). */
export const WORKER_RESTART_LADDER_MS = [1_000, 2_000, 5_000] as const;
/** Crashes this long apart start the ladder again. */
const CRASH_WINDOW_MS = 60_000;

export type WorkerLike = Pick<Worker, 'postMessage' | 'addEventListener' | 'terminate'>;

export interface RespawningWorkerOptions {
  schedule?(fn: () => void, ms: number): () => void;
  now?(): number;
  /** A new Worker took the dead one's place (the page attaches its session to it again). */
  respawned?(): void;
}

/**
 * The page's chat Worker, recreated when it dies (an `error` event): the dead one is terminated, which releases its
 * `navigator.locks` lock, and a new one starts after the ladder's step. Its new engine locks the DB, reads the unsent
 * rows and posts ENGINE_READY. Listeners stay attached across Workers; what is posted while none runs is dropped (the
 * page's pending requests were failed by the crash).
 */
export function createRespawningWorker(make: () => WorkerLike, opts: RespawningWorkerOptions = {}): Pick<Worker, 'postMessage' | 'addEventListener'> {
  const schedule = opts.schedule ?? ((fn: () => void, ms: number) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); });
  const now = opts.now ?? Date.now;
  const listeners: [string, EventListenerOrEventListenerObject][] = [];
  let crashes: number[] = [];
  let current: WorkerLike | null = null;

  function wire(w: WorkerLike) {
    for (const [type, listener] of listeners) w.addEventListener(type, listener);
    w.addEventListener('error', () => crashed(w));
  }

  function crashed(w: WorkerLike) {
    if (w !== current) return;
    current = null;
    w.terminate();
    const t = now();
    crashes = [...crashes.filter((c) => t - c < CRASH_WINDOW_MS), t];
    const delay = WORKER_RESTART_LADDER_MS[Math.min(crashes.length, WORKER_RESTART_LADDER_MS.length) - 1]!;
    schedule(() => {
      const next = make();
      current = next;
      wire(next);
      opts.respawned?.();
    }, delay);
  }

  current = make();
  wire(current);
  return {
    postMessage(message: unknown, transfer?: unknown) {
      current?.postMessage(message, transfer as Transferable[]);
    },
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      listeners.push([type, listener]);
      current?.addEventListener(type, listener);
    },
  } as Pick<Worker, 'postMessage' | 'addEventListener'>;
}
