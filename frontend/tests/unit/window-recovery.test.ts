import { describe, expect, it } from 'vitest';
import { isRecoverable, OOM_RELOAD_LIMIT, OOM_WINDOW_MS, RELOAD_COOLDOWN_MS, shouldReload, tooManyOoms } from '../../src/main/adapters/windows/recovery';

describe('window recovery', () => {
  it('reloads a crash once per cooldown, never a kill or a clean exit', () => {
    expect(shouldReload('oom', null, 0)).toBe(true);
    expect(shouldReload('oom', 0, RELOAD_COOLDOWN_MS - 1)).toBe(false);
    expect(shouldReload('crashed', 0, RELOAD_COOLDOWN_MS)).toBe(true);
    expect(isRecoverable('killed')).toBe(false);
    expect(isRecoverable('clean-exit')).toBe(false);
  });

  it(`stops reloading after ${OOM_RELOAD_LIMIT} out-of-memory crashes in ${OOM_WINDOW_MS / 60_000} min`, () => {
    const now = 10 * OOM_WINDOW_MS;
    expect(tooManyOoms([now - 60_000, now], now)).toBe(false);
    expect(tooManyOoms([now - 120_000, now - 60_000, now], now)).toBe(true);
    // An old crash no longer counts.
    expect(tooManyOoms([now - OOM_WINDOW_MS, now - 60_000, now], now)).toBe(false);
  });
});
