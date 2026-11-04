export interface CrashBreakerOptions {
  maxCrashes: number;
  windowMs: number;
  /** How long a tripped breaker stays open; omitted, it stays open until reset(). */
  cooldownMs?: number;
  now?: () => number;
}

export interface CrashBreaker {
  /** Counts one crash; true when it is the one that trips the breaker. */
  record(): boolean;
  isOpen(): boolean;
  /** Crashes inside the window so far. */
  readonly recent: number;
  reset(): void;
}

/** maxCrashes inside windowMs open the breaker: a process that keeps dying is not restarted in a hot loop. */
export function createCrashBreaker(opts: CrashBreakerOptions): CrashBreaker {
  const now = opts.now ?? Date.now;
  let crashes: number[] = [];
  let openedAt: number | null = null;
  return {
    record() {
      const t = now();
      crashes = [...crashes.filter((c) => t - c < opts.windowMs), t];
      if (crashes.length < opts.maxCrashes) return false;
      openedAt = t;
      crashes = [];
      return true;
    },
    isOpen() {
      if (openedAt === null) return false;
      if (opts.cooldownMs === undefined || now() - openedAt < opts.cooldownMs) return true;
      openedAt = null;
      return false;
    },
    get recent() {
      return crashes.length;
    },
    reset() {
      crashes = [];
      openedAt = null;
    },
  };
}
