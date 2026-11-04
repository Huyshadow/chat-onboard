export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_CAP_MS = 16_000;

/**
 * Full jitter (a uniform pick in [0, ceiling)): after a server restart, clients that dropped together
 * spread their reconnects over the whole window instead of arriving in synchronised waves.
 */
export function backoffDelay(attempt: number, random: () => number = Math.random, capMs = BACKOFF_CAP_MS): number {
  const ceiling = Math.min(capMs, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt));
  return Math.floor(random() * ceiling);
}
