import type { Scheduler } from '../../src/platform/scheduler';

/** A clock that only moves when the test says so: advance(ms) runs, in time order, what has come due. */
export function createFakeScheduler() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const schedule: Scheduler = (fn, ms) => {
    const id = ++seq;
    timers.set(id, { at: now + Math.max(0, ms), fn });
    return () => void timers.delete(id);
  };
  return {
    schedule,
    now: () => now,
    pending: () => timers.size,
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined;
        for (const entry of timers) if (entry[1].at <= until && (!next || entry[1].at < next[1].at || (entry[1].at === next[1].at && entry[0] < next[0]))) next = entry;
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = until;
    },
    runAll() {
      while (timers.size > 0) {
        const at = Math.min(...[...timers.values()].map((t) => t.at));
        this.advance(at - now);
      }
    },
  };
}
