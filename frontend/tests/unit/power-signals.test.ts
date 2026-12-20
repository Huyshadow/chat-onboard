import { describe, expect, it, vi } from 'vitest';
import { createPowerSignals, freeMemPct, LOW_POWER_POLL_MS, MEMORY_POLL_MS, parseLowPowerMode, parseMemoryLevel, type PowerMonitorPort } from '../../src/main/adapters/power/power-signals';
import type { PowerSignals } from '../../src/shared/power-signals';

describe('freeMemPct', () => {
  it('free over total (Windows: free is the available physical memory)', () => {
    expect(freeMemPct({ total: 1000, free: 80 })).toBe(8);
    expect(freeMemPct({ total: 0, free: 0 })).toBeUndefined();
  });
});

describe('parseMemoryLevel', () => {
  it('reads `sysctl -n kern.memorystatus_level`', () => {
    expect(parseMemoryLevel('43\n')).toBe(43);
    expect(parseMemoryLevel('101\n')).toBeUndefined();
    expect(parseMemoryLevel('')).toBeUndefined();
  });
});

describe('parseLowPowerMode', () => {
  it('reads the lowpowermode line of `pmset -g`', () => {
    expect(parseLowPowerMode('System-wide power settings:\n lowpowermode         1\n sleep 1\n')).toBe(true);
    expect(parseLowPowerMode(' lowpowermode         0\n')).toBe(false);
    expect(parseLowPowerMode(' sleep 1\n')).toBeUndefined();
  });
});

function setup(over: { lowPowerMode?: () => Promise<boolean | undefined>; memoryLevel?: () => Promise<number | undefined> } = {}) {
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

  it('polls the memory every 60 s', () => {
    const p = setup();
    const [poll, ms] = p.intervals[0]!;
    expect(ms).toBe(MEMORY_POLL_MS);
    expect(MEMORY_POLL_MS).toBe(60_000);
    p.setMem({ total: 1000, free: 40 });
    poll();
    expect(p.sent.at(-1)).toMatchObject({ freeMemPct: 4 });
  });

  it('macOS: free memory from memoryLevel (sysctl), not from getSystemMemoryInfo; a failed read leaves the last one', async () => {
    const levels: (number | undefined)[] = [43, undefined, 7];
    const p = setup({ memoryLevel: async () => levels.shift() });
    await Promise.resolve();
    await Promise.resolve();
    expect(p.source.current().freeMemPct).toBe(43);
    p.intervals[0]![0]();
    await Promise.resolve();
    await Promise.resolve();
    expect(p.source.current().freeMemPct).toBe(43);
    p.intervals[0]![0]();
    await Promise.resolve();
    await Promise.resolve();
    expect(p.source.current().freeMemPct).toBe(7);
  });

  it('macOS Low Power Mode from pmset, every 60 s', async () => {
    const lowPowerMode = vi.fn(async () => true);
    const p = setup({ lowPowerMode });
    await Promise.resolve();
    await Promise.resolve();
    expect(p.sent.at(-1)).toMatchObject({ lowPowerMode: true });
    expect(p.intervals.map(([, ms]) => ms)).toEqual([60_000, 60_000]);
  });

  it('each OOM crash counts in recentOoms for REACTION_POWER_OOM_MS', () => {
    const p = setup();
    p.source.markOom();
    expect(p.sent.at(-1)).toMatchObject({ recentOoms: 1 });
    p.source.markOom();
    expect(p.sent.at(-1)).toMatchObject({ recentOoms: 2 });
    p.timeouts[0]![0]();
    expect(p.source.current().recentOoms).toBe(1);
    p.timeouts[1]![0]();
    expect(p.source.current()).not.toHaveProperty('recentOoms');
    expect(p.timeouts[1]![1]).toBe(300_000);
  });
});
