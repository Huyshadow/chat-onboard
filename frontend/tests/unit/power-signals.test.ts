import { describe, expect, it, vi } from 'vitest';
import { createPowerSignals, freeMemPct, LOW_POWER_POLL_MS, MEMORY_POLL_MS, parseLowPowerMode, type PowerMonitorPort } from '../../src/main/adapters/power/power-signals';
import type { PowerSignals } from '../../src/shared/power-signals';

describe('freeMemPct', () => {
  it('Linux available, else free + file cache + purgeable (macOS keeps free near zero)', () => {
    expect(freeMemPct({ total: 1000, free: 10, available: 250 })).toBe(25);
    expect(freeMemPct({ total: 1000, free: 20, fileBacked: 200, purgeable: 30 })).toBe(25);
    expect(freeMemPct({ total: 1000, free: 80 })).toBe(8);
    expect(freeMemPct({ total: 0, free: 0 })).toBeUndefined();
  });
});

describe('parseLowPowerMode', () => {
  it('reads the lowpowermode line of `pmset -g`', () => {
    expect(parseLowPowerMode('System-wide power settings:\n lowpowermode         1\n sleep 1\n')).toBe(true);
    expect(parseLowPowerMode(' lowpowermode         0\n')).toBe(false);
    expect(parseLowPowerMode(' sleep 1\n')).toBeUndefined();
  });
});

function setup(over: { lowPowerMode?: () => Promise<boolean | undefined> } = {}) {
  const sent: PowerSignals[] = [];
  let handlers!: Parameters<PowerMonitorPort['subscribe']>[0];
  let mem = { total: 1000, free: 500 };
  const intervals: [() => void, number][] = [];
  const timeouts: [() => void, number][] = [];
  const source = createPowerSignals({
    monitor: { isOnBatteryPower: () => false, thermalState: () => 'nominal', subscribe: (h) => { handlers = h; } },
    memory: () => mem,
    oomMs: 300_000,
    onChange: (s) => sent.push(s),
    setInterval: (fn, ms) => { intervals.push([fn, ms]); return {}; },
    setTimeout: (fn, ms) => { timeouts.push([fn, ms]); return {}; },
    ...over,
  });
  return { source, sent, handlers: () => handlers, setMem: (m: typeof mem) => { mem = m; }, intervals, timeouts };
}

describe('createPowerSignals', () => {
  it('sends the first reading, then only changes', () => {
    const p = setup();
    expect(p.sent).toEqual([{ onBattery: false, thermal: 'nominal', freeMemPct: 50 }]);
    p.handlers().thermal('nominal');
    expect(p.sent).toHaveLength(1);
    p.handlers().battery(true);
    p.handlers().thermal('serious');
    p.handlers().speedLimit(70);
    expect(p.sent.at(-1)).toEqual({ onBattery: true, thermal: 'serious', freeMemPct: 50, speedLimit: 70 });
    expect(p.source.current()).toEqual(p.sent.at(-1));
  });

  it('polls the memory every 10 s', () => {
    const p = setup();
    const [poll, ms] = p.intervals[0]!;
    expect(ms).toBe(MEMORY_POLL_MS);
    p.setMem({ total: 1000, free: 40 });
    poll();
    expect(p.sent.at(-1)).toMatchObject({ freeMemPct: 4 });
  });

  it('macOS Low Power Mode from pmset, every 30 s', async () => {
    const lowPowerMode = vi.fn(async () => true);
    const p = setup({ lowPowerMode });
    await Promise.resolve();
    await Promise.resolve();
    expect(p.sent.at(-1)).toMatchObject({ lowPowerMode: true });
    expect(p.intervals.map(([, ms]) => ms)).toEqual([MEMORY_POLL_MS, LOW_POWER_POLL_MS]);
  });

  it('an OOM crash sets recentOom for REACTION_POWER_OOM_MS; a second one restarts the wait', () => {
    const p = setup();
    p.source.markOom();
    expect(p.sent.at(-1)).toMatchObject({ recentOom: true });
    p.source.markOom();
    p.timeouts[0]![0]();
    expect(p.source.current().recentOom).toBe(true);
    p.timeouts[1]![0]();
    expect(p.source.current()).not.toHaveProperty('recentOom');
    expect(p.timeouts[1]![1]).toBe(300_000);
  });
});
