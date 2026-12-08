export interface ClientIdClock {
  next(): string;
  observe(serverTs: number): void;
  readonly last: number;
}

/**
 * client_msg_id as Chat PC mints it, in the Page (v1/2: the renderer on desktop, the page main thread on the web): the server's millisecond, strictly increasing on this device.
 * The server dedupes on (user, device, client_msg_id), so an id this device already used would make a
 * new message answer with the old ACK and vanish. `last` must therefore be persisted before an id is
 * sent and passed back on restart; the wall clock alone can step backwards across a reboot.
 */
// A server clock further off than this is a bug or hostile: following it would pin this device's ids (the
// high-water mark is persisted) far in the future, or past 2^53 where last + 1 === last and ids repeat.
export const MAX_CLOCK_SKEW_MS = 86_400_000;

const plausible = (n: number | undefined): n is number => n !== undefined && Number.isSafeInteger(n) && n >= 0;

/** `offset` is the server clock minus this device's, from ENGINE_READY (F3): the id is max(server now, last + 1). */
export function createClientIdClock(opts: { now?: () => number; last?: number; offset?: number } = {}): ClientIdClock {
  const now = opts.now ?? Date.now;
  let offset = opts.offset !== undefined && Number.isSafeInteger(opts.offset) && Math.abs(opts.offset) <= MAX_CLOCK_SKEW_MS ? opts.offset : 0;
  let last = plausible(opts.last) ? opts.last : 0;
  return {
    next() {
      const t = Math.max(Math.floor(now() + offset), last + 1);
      last = t;
      return String(t);
    },
    observe(serverTs) {
      if (!plausible(serverTs)) return;
      const skew = serverTs - now();
      if (Math.abs(skew) <= MAX_CLOCK_SKEW_MS) offset = skew;
    },
    get last() {
      return last;
    },
  };
}
