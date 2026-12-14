export const RELOAD_COOLDOWN_MS = 30_000;

const RECOVERABLE = new Set(['crashed', 'oom', 'abnormal-exit', 'launch-failed', 'integrity-failure']);

/**
 * Reload a page whose renderer died, but not one that was killed on purpose ('killed', 'clean-exit')
 * and not twice in 30 s: a page that crashes on load would otherwise reload in a tight loop.
 */
/** A crash a reload can fix ('killed' and 'clean-exit' were meant). */
export const isRecoverable = (reason: string): boolean => RECOVERABLE.has(reason);

export function shouldReload(reason: string, lastReloadAt: number | null, now: number): boolean {
  if (!RECOVERABLE.has(reason)) return false;
  return lastReloadAt === null || now - lastReloadAt >= RELOAD_COOLDOWN_MS;
}

/** Out-of-memory crashes in OOM_WINDOW_MS after which the window stops reloading itself and asks the person instead. */
export const OOM_RELOAD_LIMIT = 3;
export const OOM_WINDOW_MS = 5 * 60_000;

/** `ooms`: when the window's renderer died out of memory, this crash included. True: too many, do not reload on our own. */
export function tooManyOoms(ooms: readonly number[], now: number): boolean {
  return ooms.filter((at) => now - at < OOM_WINDOW_MS).length >= OOM_RELOAD_LIMIT;
}
