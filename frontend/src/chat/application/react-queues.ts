/**
 * The two pull queues of the receiver. Priority work (the chats on screen, the pull of a reconnect or app start) starts at once and
 * the sender lane waits for it before it resends. Background work (chats that are not open, with `since`) is one job at a time, at
 * least REACT_BACKGROUND_GAP_MS apart, and does not start while priority has work, so it never slows the active chat. A job that is
 * running is never cut short: "pauses" means the next one does not start.
 */

/** Between two background jobs (one call of at most 20 chats each). */
export const REACT_BACKGROUND_GAP_MS = 1_000;

export interface ReactQueues {
  /** Runs first and at once; settles with the job (the reconnect waits for it before it resends). */
  priority(job: () => Promise<void>): Promise<void>;
  /** Queued after the jobs already waiting; a job that fails is not retried here (the owner decides). */
  background(job: () => Promise<void>): void;
  /** A chat that was opened: whatever the owner holds for it in the background goes to priority instead. */
  promote(conv: number): void;
  /** A priority job runs now: the scheduled sync does not start a run then. */
  priorityBusy(): boolean;
  /** Settles when no priority job runs and no background job runs or waits (a pending gap does not count). */
  idle(): Promise<void>;
}

export interface ReactQueuesDeps {
  setTimer(fn: () => void, ms: number): () => void;
  /** The owner of the queued background work drops `conv` from it (the chat is pulled as priority now). */
  promoted?(conv: number): void;
}

export function createReactQueues(deps: ReactQueuesDeps): ReactQueues {
  let busy = 0;
  let running = false;
  let gap: (() => void) | null = null;
  const waiting: (() => Promise<void>)[] = [];
  let idlers: (() => void)[] = [];

  const settleIdle = () => {
    if (busy > 0 || running || waiting.length > 0) return;
    const now = idlers;
    idlers = [];
    for (const resolve of now) resolve();
  };

  /** Starts the next background job when priority is idle, none runs and the gap since the last one has passed. */
  const pump = () => {
    if (busy > 0 || running || gap !== null) return;
    const job = waiting.shift();
    if (!job) {
      settleIdle();
      return;
    }
    running = true;
    new Promise<void>((resolve) => resolve(job()))
      .catch(() => undefined)
      .finally(() => {
        running = false;
        gap = deps.setTimer(() => {
          gap = null;
          pump();
        }, REACT_BACKGROUND_GAP_MS);
        settleIdle();
      });
  };

  return {
    priority(job) {
      busy += 1;
      return new Promise<void>((resolve) => resolve(job())).finally(() => {
        busy -= 1;
        pump();
        settleIdle();
      });
    },

    background(job) {
      waiting.push(job);
      pump();
    },

    promote(conv) {
      deps.promoted?.(conv);
    },

    priorityBusy() {
      return busy > 0;
    },

    idle() {
      if (busy === 0 && !running && waiting.length === 0) return Promise.resolve();
      return new Promise<void>((resolve) => idlers.push(resolve));
    },
  };
}
