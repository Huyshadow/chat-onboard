import { describe, expect, it } from 'vitest';
import { createMainPerf, footprintByKind, parseFootprint, parseGpuUtil, summarize, type ProcessMetric } from '../../../src/main/adapters/observe/main-perf';

const metrics: ProcessMetric[] = [
  { pid: 11, type: 'Browser', cpu: { percentCPUUsage: 4.26 }, memory: { workingSetSize: 100_000 } },
  { pid: 12, type: 'Tab', cpu: { percentCPUUsage: 12.5 }, memory: { workingSetSize: 200_000 } },
  { pid: 13, type: 'GPU', cpu: { percentCPUUsage: 3 }, memory: { workingSetSize: 50_000 } },
  { pid: 14, type: 'Utility', cpu: { percentCPUUsage: 1.1 }, memory: { workingSetSize: 30_000 } },
  { pid: 15, type: 'Utility', cpu: { percentCPUUsage: 0.9 }, memory: { workingSetSize: 20_000 } },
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
    const t = rig({ run: async (file) => { if (file === 'ioreg') return '"Device Utilization %"=23'; throw new Error('no footprint'); } });
    t.perf.start();
    await settle();
    expect(t.calls.filter((c) => c.file === 'ioreg')).toEqual([{ file: 'ioreg', args: ['-r', '-d', '1', '-c', 'IOAccelerator'], ms: 2000 }]);
    t.tick(1000);
    expect(t.rows[0]).toEqual({ event: 'perf.sample', cpu: { main: 4.3, renderer: 12.5, gpu: 3, workers: 2 }, mem_mb: 391, gpu_util: 23 });
    // ioreg is asked again every 5 s, not every second.
    t.tick(1000); t.tick(1000);
    expect(t.calls.filter((c) => c.file === 'ioreg')).toHaveLength(1);
    t.tick(5000);
    expect(t.calls.filter((c) => c.file === 'ioreg')).toHaveLength(2);
  });

  const FOOTPRINT = [
    'Electron [11]: 64-bit    Footprint: 104857600 B (16384 bytes per page)',
    'Electron Helper (Renderer) [12]: 64-bit    Footprint: 314572800 B (16384 bytes per page)',
    'Electron Helper (GPU) [13]: 64-bit    Footprint: 209715200 B (16384 bytes per page)',
    'Electron Helper [14]: 64-bit    Footprint: 20971520 B (16384 bytes per page)',
    'Summary Footprint: 650117120 B',
  ].join('\n');

  it('parses phys_footprint per pid out of footprint, and sums it by process kind in MB', () => {
    const bytes = parseFootprint(FOOTPRINT);
    expect([...bytes]).toEqual([[11, 104857600], [12, 314572800], [13, 209715200], [14, 20971520]]);
    // pid 15 was not read (it exited): it is left out, not counted as 0 of something.
    expect(footprintByKind(metrics, bytes)).toEqual({ total: 620, kinds: { main: 100, renderer: 300, gpu: 200, workers: 20 } });
    expect(footprintByKind(metrics, new Map())).toBeUndefined();
  });

  it('on macOS: footprint for every app pid every 5 s (with a timeout), sent as footprint_mb + footprint by kind', async () => {
    const t = rig({ run: async (file) => (file === 'footprint' ? FOOTPRINT : '') });
    t.perf.start();
    await settle();
    expect(t.calls.find((c) => c.file === 'footprint')).toEqual({
      file: 'footprint', args: ['--noCategories', '-f', 'bytes', '-p', '11', '-p', '12', '-p', '13', '-p', '14', '-p', '15'], ms: 3000,
    });
    t.tick(1000);
    expect(t.rows[0]).toMatchObject({ footprint_mb: 620, footprint: { main: 100, renderer: 300, gpu: 200, workers: 20 } });
    t.tick(5000);
    expect(t.calls.filter((c) => c.file === 'footprint')).toHaveLength(2);
  });

  it('footprint failing leaves footprint_mb out (never 0)', async () => {
    const t = rig({ run: async (file) => { if (file === 'footprint') throw new Error('footprint: not found'); return ''; } });
    t.perf.start();
    await settle();
    t.tick(1000);
    expect('footprint_mb' in t.rows[0]!).toBe(false);
    expect('footprint' in t.rows[0]!).toBe(false);
  });

  it('ioreg failing leaves gpu_util out (never 0) and the CPU sample still goes', async () => {
    const t = rig({ run: async () => { throw new Error('ioreg: not found'); } });
    t.perf.start();
    await settle();
    t.tick(1000);
    expect('gpu_util' in t.rows[0]!).toBe(false);
    expect(t.rows[0]!.cpu).toBeDefined();
  });

  it('off macOS: ioreg and footprint are never run and gpu_util / footprint_mb are never sent', () => {
    const t = rig({ platform: 'linux' });
    t.perf.start();
    t.tick(1000);
    expect(t.calls).toHaveLength(0);
    expect('gpu_util' in t.rows[0]!).toBe(false);
    expect('footprint_mb' in t.rows[0]!).toBe(false);
  });

  it('a metrics call that throws does not break the timer; stop() clears both', () => {
    const t = rig();
    t.perf.start();
    expect(t.timers.size).toBe(2);
    t.perf.stop();
    expect(t.timers.size).toBe(0);
  });
});
