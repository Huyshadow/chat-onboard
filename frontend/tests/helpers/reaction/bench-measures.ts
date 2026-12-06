// Renderer benchmark: the pure math that turns a Chrome trace, a play's frame times and the observe log into the report's
// CPU / GPU / frame / freeze numbers. Standalone (no Playwright), so unit tests and the e2e specs share it. A number the
// input cannot give is null ("missing" in the report), never 0.

export interface TraceEvent {
  ph: string;
  name: string;
  cat?: string;
  pid: number;
  tid: number;
  ts?: number;
  dur?: number;
  args?: Record<string, unknown>;
}
/** Trace timestamps, µs. */
export interface Window { from: number; to: number }

type ThreadKind = 'main' | 'worker' | 'gpu';
const KIND_OF: Record<string, ThreadKind> = {
  CrRendererMain: 'main',
  'DedicatedWorker thread': 'worker',
  VizCompositorThread: 'gpu',
  CrGpuMain: 'gpu',
};
// The scheduler's top-level task: everything else a thread does is nested inside one.
const TOP_LEVEL = new Set(['RunTask', 'ThreadControllerImpl::RunTask']);

const overlap = (e: TraceEvent, w: Window) => Math.max(0, Math.min((e.ts ?? 0) + (e.dur ?? 0), w.to) - Math.max(e.ts ?? 0, w.from));

/** Busy time of the renderer main thread, all dedicated workers and the GPU/compositor threads, in ms per second of `w`. */
export function busyByThread(events: TraceEvent[], w: Window): { mainMsPerS: number | null; workerMsPerS: number | null; gpuMsPerS: number | null } {
  const kinds = new Map<string, ThreadKind>();
  for (const e of events) {
    if (e.ph !== 'M' || e.name !== 'thread_name') continue;
    const kind = KIND_OF[String(e.args?.name ?? '')];
    if (kind) kinds.set(`${e.pid}:${e.tid}`, kind);
  }
  const seen = new Set<ThreadKind>(kinds.values());
  const busyUs: Record<ThreadKind, number> = { main: 0, worker: 0, gpu: 0 };
  for (const e of events) {
    if (e.ph !== 'X' || !TOP_LEVEL.has(e.name)) continue;
    const kind = kinds.get(`${e.pid}:${e.tid}`);
    if (kind) busyUs[kind] += overlap(e, w);
  }
  const seconds = (w.to - w.from) / 1e6;
  const rate = (k: ThreadKind) => (seen.has(k) && seconds > 0 ? Math.round((busyUs[k] / 1000 / seconds) * 10) / 10 : null);
  return { mainMsPerS: rate('main'), workerMsPerS: rate('worker'), gpuMsPerS: rate('gpu') };
}

/** Frames the compositor presented vs dropped in `w`, from PipelineReporter; null when the trace has none. */
export function presentedFrames(events: TraceEvent[], w: Window): { presented: number; dropped: number } | null {
  let presented = 0;
  let dropped = 0;
  let any = false;
  for (const e of events) {
    if (e.name !== 'PipelineReporter' || e.ts === undefined || e.ts < w.from || e.ts >= w.to) continue;
    const state = (e.args?.chrome_frame_reporter as { state?: string } | undefined)?.state;
    if (!state) continue;
    any = true;
    if (state === 'STATE_PRESENTED_ALL' || state === 'STATE_PRESENTED_PARTIAL') presented++;
    else if (state === 'STATE_DROPPED') dropped++;
  }
  return any ? { presented, dropped } : null;
}

const FRAME_MS = 1000 / 60;

/** The longest gap between two drawn frames that overlaps an input (ms, same clock), and the 60 fps frames lost in such gaps. */
export function freezeDuringInput(frameTimes: number[], inputs: { at: number; duration: number }[]): { maxGapMs: number; framesLost: number } | null {
  if (frameTimes.length < 2) return null;
  let maxGapMs = 0;
  let framesLost = 0;
  for (let i = 1; i < frameTimes.length; i++) {
    const a = frameTimes[i - 1]!;
    const b = frameTimes[i]!;
    if (!inputs.some((x) => x.at < b && x.at + x.duration > a)) continue;
    const gap = b - a;
    maxGapMs = Math.max(maxGapMs, gap);
    framesLost += Math.max(0, Math.round(gap / FRAME_MS) - 1);
  }
  return { maxGapMs: Math.round(maxGapMs * 10) / 10, framesLost };
}

export interface PerfSample {
  event: 'perf.sample';
  ts_client: { wall: number };
  cpu?: Record<string, number>;
  mem_mb?: Record<string, number>;
  gpu_util?: number;
}

/** The desktop main process's perf.sample events (observe ndjson) whose wall clock falls in [from, to]. */
export function perfSamplesIn(ndjson: string, from: number, to: number): PerfSample[] {
  const out: PerfSample[] = [];
  for (const line of ndjson.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as PerfSample;
      if (e.event === 'perf.sample' && e.ts_client?.wall >= from && e.ts_client.wall <= to) out.push(e);
    } catch {
      // a torn last line
    }
  }
  return out;
}

/** p95 of input durations and INP (the worst one, as Chrome's INP for fewer than 50 interactions); null without inputs. */
export function inputSummary(inputs: { duration: number }[]): { inputP95: number | null; inp: number | null } {
  if (inputs.length === 0) return { inputP95: null, inp: null };
  const d = inputs.map((x) => x.duration).sort((a, b) => a - b);
  return { inputP95: d[Math.min(d.length - 1, Math.floor(d.length * 0.95))]!, inp: d[d.length - 1]! };
}
