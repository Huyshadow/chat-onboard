export const RELOAD_COOLDOWN_MS = 30_000;

const RECOVERABLE = new Set(['crashed', 'oom', 'abnormal-exit', 'launch-failed', 'integrity-failure']);

/**
 * Reload a page whose renderer died, but not one that was killed on purpose ('killed', 'clean-exit')
 * and not twice in 30 s: a page that crashes on load would otherwise reload in a tight loop.
 */
export function shouldReload(reason: string, lastReloadAt: number | null, now: number): boolean {
  if (!RECOVERABLE.has(reason)) return false;
  return lastReloadAt === null || now - lastReloadAt >= RELOAD_COOLDOWN_MS;
}
