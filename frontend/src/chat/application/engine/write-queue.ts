import { DAL_WRITE_MAX_DELAY_MS, DAL_WRITE_MAX_ITEMS } from '@shared/limits';

interface Entry<Op> {
  op: Op;
  /** When it was queued (`stats().oldest_ms`). */
  at: number;
  resolve(): void;
  reject(error: unknown): void;
}

export function createWriteQueue<Op>(
  deps: { commit(ops: Op[]): Promise<void>; schedule(fn: () => void, ms: number): () => void; /** Clock for `stats` (ms); absent: Date.now. */ now?(): number },
  { maxItems = DAL_WRITE_MAX_ITEMS, maxDelayMs = DAL_WRITE_MAX_DELAY_MS }: { maxItems?: number; maxDelayMs?: number } = {},
): { push(op: Op): Promise<void>; flush(): Promise<void>; readonly size: number; /** For the harness: writes waiting (the batch in flight included) and the oldest one's wait. */ stats(): { depth: number; oldest_ms: number } } {
  const clock = deps.now ?? Date.now;
  const pending: Entry<Op>[] = [];
  let active: Promise<void> | undefined;
  let cancelTimer: (() => void) | undefined;

  async function drain(): Promise<void> {
    try {
      while (pending.length > 0) {
        const batch = pending.slice(0, maxItems);
        await deps.commit(batch.map(({ op }) => op));
        pending.splice(0, batch.length);
        for (const entry of batch) entry.resolve();
      }
    } catch (error) {
      // The next flush retries in order, even though the callers learn that this attempt failed.
      for (const entry of pending) entry.reject(error);
      throw error;
    } finally {
      active = undefined;
    }
  }

  function flush(): Promise<void> {
    cancelTimer?.();
    cancelTimer = undefined;
    if (active) return active;
    if (pending.length === 0) return Promise.resolve();
    let finish!: () => void;
    let fail!: (error: unknown) => void;
    const result = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    active = result;
    void drain().then(finish, fail);
    return result;
  }

  function flushInBackground() {
    // The corresponding push promises carry the failure.
    void flush().catch(() => undefined);
  }

  return {
    push(op) {
      const result = new Promise<void>((resolve, reject) => pending.push({ op, at: clock(), resolve, reject }));
      if (pending.length >= maxItems) flushInBackground();
      else if (!active) cancelTimer ??= deps.schedule(flushInBackground, maxDelayMs);
      return result;
    },
    flush,
    get size() { return pending.length; },
    stats: () => ({ depth: pending.length, oldest_ms: pending.length === 0 ? 0 : Math.max(0, clock() - pending[0]!.at) }),
  };
}
