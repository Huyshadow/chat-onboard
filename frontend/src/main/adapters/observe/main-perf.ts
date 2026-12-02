// Test harness only (CHAT_OBSERVE=1): what only the Electron main process can see of the app's cost. Once a second it emits a
// `perf.sample {cpu: {main, renderer, gpu, workers}, mem_mb}` from `app.getAppMetrics()`, and on macOS every 5 s it asks
// `ioreg -r -d 1 -c IOAccelerator` for "Device Utilization %" and adds `gpu_util`. A failed or missing ioreg (or another platform)
// leaves `gpu_util` out; it is never a made-up zero. The renderer's own sample (fps, long tasks, heap, queues) is a separate event of the
// same device: the collector keeps the last value of each gauge, so the two read as one row.
import type { ReactObserver } from '@shared/observe/event';

/** The part of Electron's ProcessMetric this reads (`app.getAppMetrics()`). */
export interface ProcessMetric {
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

export function createMainPerf(d: MainPerfDeps): MainPerf {
  let timer: unknown;
  let gpuTimer: unknown;
  let gpuUtil: number | undefined;
  let gpuBusy = false;

  const sample = () => {
    try {
      const { cpu, mem_mb } = summarize(d.metrics());
      d.observe.emit('perf.sample', { cpu, mem_mb, ...(gpuUtil !== undefined && { gpu_util: gpuUtil }) });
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

  return {
    start() {
      if (timer !== undefined) return;
      timer = d.setInterval(sample, MAIN_SAMPLE_MS);
      // The GPU figure is macOS only (ioreg); elsewhere the field is never sent.
      if (d.platform === 'darwin') {
        readGpu();
        gpuTimer = d.setInterval(readGpu, GPU_SAMPLE_MS);
      }
    },
    stop() {
      if (timer !== undefined) d.clearInterval(timer);
      if (gpuTimer !== undefined) d.clearInterval(gpuTimer);
      timer = gpuTimer = undefined;
    },
  };
}
