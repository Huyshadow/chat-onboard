// Test harness only (CHAT_OBSERVE=1): what only the Electron main process can see of the app's cost. Once a second it emits a
// `perf.sample {cpu: {main, renderer, gpu, workers}, mem_mb}` from `app.getAppMetrics()`, and on macOS every 5 s it asks
// `ioreg -r -d 1 -c IOAccelerator` for "Device Utilization %" and adds `gpu_util`, and asks `footprint` for each app process's
// phys_footprint (Activity Monitor's "Memory", what the OS charges the app) and adds `footprint_mb` with `footprint {main, renderer,
// gpu, workers}`. `mem_mb` (the working set) counts shared pages once per process, so it reads higher than the real cost. A failed
// or missing tool (or another platform) leaves its field out; it is never a made-up zero. The renderer's own sample (fps, long tasks, heap, queues) is a separate event of the
// same device: the collector keeps the last value of each gauge, so the two read as one row.
import type { ReactObserver } from '@shared/observe/event';

/** The part of Electron's ProcessMetric this reads (`app.getAppMetrics()`). */
export interface ProcessMetric {
  pid: number;
  type: string;
  cpu: { percentCPUUsage: number };
  memory: { workingSetSize: number };
}

export interface MainPerfDeps {
  observe: ReactObserver;
  metrics(): readonly ProcessMetric[];
  platform: string;
  /** `execFile` with a timeout; rejects on failure. */
  run(file: string, args: string[], timeoutMs: number): Promise<string>;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface MainPerf {
  start(): void;
  stop(): void;
}

export const MAIN_SAMPLE_MS = 1000;
export const GPU_SAMPLE_MS = 5000;
const IOREG_TIMEOUT_MS = 2000;
const FOOTPRINT_TIMEOUT_MS = 3000;

/** Electron process type -> the key of `cpu`. Anything that is not the browser, a page or the GPU process (utility workers, the network service) is `workers`. */
export function procKey(type: string): 'main' | 'renderer' | 'gpu' | 'workers' {
  if (type === 'Browser') return 'main';
  if (type === 'Tab') return 'renderer';
  if (type === 'GPU') return 'gpu';
  return 'workers';
}

/** Percent per process kind (summed within a kind) and the whole app's working set in MB. */
export function summarize(metrics: readonly ProcessMetric[]): { cpu: Record<'main' | 'renderer' | 'gpu' | 'workers', number>; mem_mb: number } {
  const cpu = { main: 0, renderer: 0, gpu: 0, workers: 0 };
  let workingSetKb = 0;
  for (const m of metrics) {
    cpu[procKey(m.type)] += m.cpu.percentCPUUsage;
    workingSetKb += m.memory.workingSetSize;
  }
  const round = (n: number) => Math.round(n * 10) / 10;
  return { cpu: { main: round(cpu.main), renderer: round(cpu.renderer), gpu: round(cpu.gpu), workers: round(cpu.workers) }, mem_mb: Math.round(workingSetKb / 1024) };
}

/** "Device Utilization %" out of `ioreg`'s PerformanceStatistics; the largest across accelerators; undefined when it is not there. */
export function parseGpuUtil(ioreg: string): number | undefined {
  let best: number | undefined;
  for (const m of ioreg.matchAll(/"Device Utilization %"\s*=\s*(\d+)/g)) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n >= 0 && n <= 100 && (best === undefined || n > best)) best = n;
  }
  return best;
}

/** pid -> phys_footprint in bytes, out of `footprint --noCategories -f bytes -p <pid>...`. */
export function parseFootprint(out: string): Map<number, number> {
  const bytes = new Map<number, number>();
  for (const m of out.matchAll(/\[(\d+)\]:.*?Footprint: (\d+) B/g)) bytes.set(Number(m[1]), Number(m[2]));
  return bytes;
}

export type Footprint = { total: number; kinds: Record<'main' | 'renderer' | 'gpu' | 'workers', number> };

/** MB per process kind and in all; undefined when no process of the app was read. */
export function footprintByKind(metrics: readonly ProcessMetric[], bytes: ReadonlyMap<number, number>): Footprint | undefined {
  const kinds = { main: 0, renderer: 0, gpu: 0, workers: 0 };
  let total = 0;
  let read = 0;
  for (const m of metrics) {
    const b = bytes.get(m.pid);
    if (b === undefined) continue;
    kinds[procKey(m.type)] += b;
    total += b;
    read += 1;
  }
  if (read === 0) return undefined;
  const mb = (n: number) => Math.round(n / 1_048_576);
  return { total: mb(total), kinds: { main: mb(kinds.main), renderer: mb(kinds.renderer), gpu: mb(kinds.gpu), workers: mb(kinds.workers) } };
}

export function createMainPerf(d: MainPerfDeps): MainPerf {
  let timer: unknown;
  let gpuTimer: unknown;
  let gpuUtil: number | undefined;
  let gpuBusy = false;
  let footprint: Footprint | undefined;
  let footprintBusy = false;

  const sample = () => {
    try {
      const { cpu, mem_mb } = summarize(d.metrics());
      d.observe.emit('perf.sample', {
        cpu, mem_mb,
        ...(gpuUtil !== undefined && { gpu_util: gpuUtil }),
        ...(footprint && { footprint_mb: footprint.total, footprint: footprint.kinds }),
      });
    } catch {
      // Observing must never break what it watches.
    }
  };
  const readGpu = () => {
    if (gpuBusy) return;
    gpuBusy = true;
    d.run('ioreg', ['-r', '-d', '1', '-c', 'IOAccelerator'], IOREG_TIMEOUT_MS)
      .then((out) => { gpuUtil = parseGpuUtil(out); }, () => { gpuUtil = undefined; })
      .finally(() => { gpuBusy = false; });
  };
  const readFootprint = () => {
    if (footprintBusy) return;
    let metrics: readonly ProcessMetric[];
    try { metrics = d.metrics(); } catch { return; }
    if (metrics.length === 0) return;
    footprintBusy = true;
    d.run('footprint', ['--noCategories', '-f', 'bytes', ...metrics.flatMap((m) => ['-p', String(m.pid)])], FOOTPRINT_TIMEOUT_MS)
      .then((out) => { footprint = footprintByKind(metrics, parseFootprint(out)); }, () => { footprint = undefined; })
      .finally(() => { footprintBusy = false; });
  };
  const readMac = () => { readGpu(); readFootprint(); };

  return {
    start() {
      if (timer !== undefined) return;
      timer = d.setInterval(sample, MAIN_SAMPLE_MS);
      // The GPU and footprint figures are macOS only (ioreg, footprint); elsewhere the fields are never sent.
      if (d.platform === 'darwin') {
        readMac();
        gpuTimer = d.setInterval(readMac, GPU_SAMPLE_MS);
      }
    },
    stop() {
      if (timer !== undefined) d.clearInterval(timer);
      if (gpuTimer !== undefined) d.clearInterval(gpuTimer);
      timer = gpuTimer = undefined;
    },
  };
}
