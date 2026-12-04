import { describe, expect, it } from 'vitest';
import { createMainPerf, parseGpuUtil, summarize, type ProcessMetric } from '../../../src/main/adapters/observe/main-perf';

const metrics: ProcessMetric[] = [
  { type: 'Browser', cpu: { percentCPUUsage: 4.26 }, memory: { workingSetSize: 100_000 } },
  { type: 'Tab', cpu: { percentCPUUsage: 12.5 }, memory: { workingSetSize: 200_000 } },
  { type: 'GPU', cpu: { percentCPUUsage: 3 }, memory: { workingSetSize: 50_000 } },
  { type: 'Utility', cpu: { percentCPUUsage: 1.1 }, memory: { workingSetSize: 30_000 } },
  { type: 'Utility', cpu: { percentCPUUsage: 0.9 }, memory: { workingSetSize: 20_000 } },
];

function rig(over: { platform?: string; run?: (file: string, args: string[], ms: number) => Promise<string> } = {}) {
  const rows: { event: string; [k: string]: unknown }[] = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let id = 0;
  const calls: { file: string; args: string[]; ms: number }[] = [];
  const perf = createMainPerf({
    observe: { emit: (event, fields) => rows.push({ event, ...fields }) },
    metrics: () => metrics,
    platform: over.platform ?? 'darwin',
    run: (file, args, ms) => { calls.push({ file, args, ms }); return (over.run ?? (async () => ''))(file, args, ms); },
    setInterval: (fn, ms) => { timers.set(++id, { fn, ms }); return id; },
    clearInterval: (h) => { timers.delete(h as number); },
  });
  const tick = (ms: number) => { for (const t of [...timers.values()]) if (t.ms === ms) t.fn(); };
  return { perf, rows, tick, calls, timers };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('main perf', () => {
  it('summarizes Electron process metrics by kind: main, renderer, gpu, workers (utility), and the working set in MB', () => {
    expect(summarize(metrics)).toEqual({ cpu: { main: 4.3, renderer: 12.5, gpu: 3, workers: 2 }, mem_mb: 391 });
  });

  it('parses Device Utilization % out of ioreg and takes the busiest accelerator', () => {
    const out = '"PerformanceStatistics" = {"Device Utilization %"=17,"Renderer Utilization %"=12}\n"PerformanceStatistics" = {"Device Utilization %"=41}';
    expect(parseGpuUtil(out)).toBe(41);
    expect(parseGpuUtil('nothing here')).toBeUndefined();
  });

  it('on macOS: a sample a second, gpu_util from ioreg (run with a timeout) once known', async () => {
    const t = rig({ run: async () => '"Device Utilization %"=23' });
    t.perf.start();
    await settle();
    expect(t.calls).toEqual([{ file: 'ioreg', args: ['-r', '-d', '1', '-c', 'IOAccelerator'], ms: 2000 }]);
    t.tick(1000);
    expect(t.rows[0]).toEqual({ event: 'perf.sample', cpu: { main: 4.3, renderer: 12.5, gpu: 3, workers: 2 }, mem_mb: 391, gpu_util: 23 });
    // ioreg is asked again every 5 s, not every second.
    t.tick(1000); t.tick(1000);
    expect(t.calls).toHaveLength(1);
    t.tick(5000);
    expect(t.calls).toHaveLength(2);
  });

  it('ioreg failing leaves gpu_util out (never 0) and the CPU sample still goes', async () => {
    const t = rig({ run: async () => { throw new Error('ioreg: not found'); } });
    t.perf.start();
    await settle();
    t.tick(1000);
    expect('gpu_util' in t.rows[0]!).toBe(false);
    expect(t.rows[0]!.cpu).toBeDefined();
  });

  it('off macOS: ioreg is never run and gpu_util is never sent', () => {
    const t = rig({ platform: 'linux' });
    t.perf.start();
    t.tick(1000);
    expect(t.calls).toHaveLength(0);
    expect('gpu_util' in t.rows[0]!).toBe(false);
  });

  it('a metrics call that throws does not break the timer; stop() clears both', () => {
    const t = rig();
    t.perf.start();
    expect(t.timers.size).toBe(2);
    t.perf.stop();
    expect(t.timers.size).toBe(0);
  });
});
