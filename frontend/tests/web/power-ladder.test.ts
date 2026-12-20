import { describe, expect, it } from 'vitest';
import { createPowerLadder, powerLimits, targetLevel } from '../../src/renderer/lib/reaction-anim/core/power-ladder';
import { DEFAULT_REACTION_CONFIG } from '../../src/shared/reaction-config';

const c = DEFAULT_REACTION_CONFIG;

describe('targetLevel: the worst level any signal asks for', () => {
  it('no signal, or every signal calm = full', () => {
    expect(targetLevel({}, c)).toBe('full');
    expect(targetLevel({ onBattery: false, lowPowerMode: false, thermal: 'nominal', speedLimit: 100, freeMemPct: 40, recentOoms: 0, cpu: 'fair' }, c)).toBe('full');
  });

  it.each([
    [{ onBattery: true }, 'reduced'],
    [{ lowPowerMode: true }, 'minimal'],
    [{ thermal: 'fair' as const }, 'reduced'],
    [{ thermal: 'serious' as const }, 'minimal'],
    [{ thermal: 'critical' as const }, 'minimal'],
    [{ speedLimit: 80 }, 'reduced'],
    [{ speedLimit: 40 }, 'minimal'],
    [{ freeMemPct: 9 }, 'reduced'],
    [{ freeMemPct: 4 }, 'minimal'],
    [{ recentOoms: 1 }, 'reduced'],
    [{ recentOoms: 2 }, 'minimal'],
    [{ cpu: 'serious' as const }, 'reduced'],
    [{ cpu: 'critical' as const }, 'minimal'],
    [{ jank: 'nominal' as const }, 'full'],
    [{ jank: 'serious' as const }, 'reduced'],
    [{ jank: 'critical' as const }, 'minimal'],
  ])('%o → %s', (signals, level) => {
    expect(targetLevel(signals, c)).toBe(level);
  });

  it('the worst wins; REACTION_POWER_ON_BATTERY=full ignores the battery alone', () => {
    expect(targetLevel({ onBattery: true, cpu: 'critical' }, c)).toBe('minimal');
    expect(targetLevel({ onBattery: true }, { ...c, powerOnBattery: 'full' })).toBe('full');
  });
});

describe('createPowerLadder: down at once, up one step per REACTION_POWER_UP_MS', () => {
  it('drops straight to the target', () => {
    const ladder = createPowerLadder({ upMs: 60_000, now: () => 0 });
    expect(ladder.update('minimal')).toBe('minimal');
  });

  it('climbs one step after upMs of better signals, and the next step waits again', () => {
    let t = 0;
    const ladder = createPowerLadder({ upMs: 60_000, now: () => t });
    ladder.update('minimal');
    t = 1_000;
    expect(ladder.update('full')).toBe('minimal');
    t = 60_999;
    expect(ladder.update('full')).toBe('minimal');
    t = 61_000;
    expect(ladder.update('full')).toBe('reduced');
    t = 100_000;
    expect(ladder.update('full')).toBe('reduced');
    t = 121_000;
    expect(ladder.update('full')).toBe('full');
  });

  it('a bad sample while waiting starts the wait over (no flapping)', () => {
    let t = 0;
    const ladder = createPowerLadder({ upMs: 60_000, now: () => t });
    ladder.update('reduced');
    t = 1_000;
    ladder.update('full');
    t = 50_000;
    expect(ladder.update('reduced')).toBe('reduced');
    t = 70_000;
    expect(ladder.update('full')).toBe('reduced');
    t = 130_000;
    expect(ladder.update('full')).toBe('full');
  });
});

describe('powerLimits', () => {
  it('full = the configured limits', () => {
    expect(powerLimits('full', c)).toEqual({ receive: { small: 32, big: 1 }, smallCap: 40, maxLoaded: 24, addWorkers: true, hover: true, solo: false });
  });
  it('reduced = the REACTION_POWER_REDUCED_* keys', () => {
    expect(powerLimits('reduced', c)).toEqual({ receive: { small: 12, big: 1 }, smallCap: 20, maxLoaded: 12, addWorkers: true, hover: false, solo: false });
  });
  it('minimal = no received plays, my own under a small cap, the fixed pool only', () => {
    expect(powerLimits('minimal', c)).toEqual({ receive: { small: 0, big: 0 }, smallCap: 8, maxLoaded: 6, addWorkers: false, hover: false, solo: false });
  });
  it('minimal from a critical CPU or jank is solo; from anything else it is not', () => {
    expect(powerLimits('minimal', c, { cpu: 'critical' }).solo).toBe(true);
    expect(powerLimits('minimal', c, { jank: 'critical', onBattery: true }).solo).toBe(true);
    expect(powerLimits('minimal', c, { lowPowerMode: true, jank: 'serious' }).solo).toBe(false);
    // Still climbing from a critical CPU that has eased: no longer solo.
    expect(powerLimits('minimal', c, { cpu: 'nominal' }).solo).toBe(false);
    expect(powerLimits('reduced', c, { cpu: 'critical' }).solo).toBe(false);
  });
  it('REACTION_RECEIVE_LIMIT=0 has no share until minimal', () => {
    const off = { ...c, receiveLimit: false };
    expect(powerLimits('full', off).receive).toEqual({ small: Infinity, big: Infinity });
    expect(powerLimits('reduced', off).receive).toEqual({ small: 12, big: Infinity });
    expect(powerLimits('minimal', off).receive).toEqual({ small: 0, big: 0 });
  });
});
