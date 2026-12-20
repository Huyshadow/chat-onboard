// Renderer benchmark: the pure math that turns a Chrome trace, a play's frame times and the observe log into the report's
// CPU / GPU / frame / freeze numbers. Standalone (no Playwright), so unit tests and the e2e specs share it. A number the
// input cannot give is null ("missing" in the report), never 0.

import { closeSync, openSync, readSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import type { MemoryDump } from './memory-dump';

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
const overlap = (e: TraceEvent, w: Window) => Math.max(0, Math.min((e.ts ?? 0) + (e.dur ?? 0), w.to) - Math.max(e.ts ?? 0, w.from));

/** Debug view of a trace: per named thread, the total ms of each complete-slice name, largest first (top 25). */
export function sliceTimesByThread(events: TraceEvent[]): Record<string, [string, number][]> {
  const names = new Map<string, string>();
  for (const e of events) if (e.ph === 'M' && e.name === 'thread_name') names.set(`${e.pid}:${e.tid}`, `${String(e.args?.name ?? '')} ${e.pid}:${e.tid}`);
  const byThread = new Map<string, Map<string, number>>();
  for (const e of events) {
    const thread = names.get(`${e.pid}:${e.tid}`);
    if (e.ph !== 'X' || !thread || !/Worker|CrRendererMain|Viz|Gpu/.test(thread)) continue;
    const m = byThread.get(thread) ?? new Map<string, number>();
    m.set(e.name, (m.get(e.name) ?? 0) + (e.dur ?? 0) / 1000);
    byThread.set(thread, m);
  }
  return Object.fromEntries([...byThread].map(([t, m]) => [t, [...m].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([n, ms]) => [n, Math.round(ms)] as [string, number])]));
}

/**
 * Busy time of the renderer main thread, all dedicated workers and the GPU/compositor threads, in ms per second of `w`: the
 * union of every complete slice on the thread (minus `benchmark` markers). Not only the scheduler's RunTask: a worker's requestAnimationFrame callbacks run
 * under a top-level FireAnimationFrame (and the canvas flush after it), outside any RunTask (desktop trace, 8 Dec).
 */
export function busyByThread(events: TraceEvent[], w: Window): { mainMsPerS: number | null; workerMsPerS: number | null; gpuMsPerS: number | null } {
  const kinds = new Map<string, ThreadKind>();
  for (const e of events) {
    if (e.ph !== 'M' || e.name !== 'thread_name') continue;
    const kind = KIND_OF[String(e.args?.name ?? '')];
    if (kind) kinds.set(`${e.pid}:${e.tid}`, kind);
  }
  const seen = new Set<ThreadKind>(kinds.values());
  const slices = new Map<string, TraceEvent[]>();
  for (const e of events) {
    // `benchmark` slices (PipelineReporter) span a frame's whole life, not work on the thread.
    if (e.ph !== 'X' || e.ts === undefined || !kinds.has(`${e.pid}:${e.tid}`) || e.cat?.split(',').includes('benchmark')) continue;
    const key = `${e.pid}:${e.tid}`;
    const list = slices.get(key) ?? [];
    list.push(e);
    slices.set(key, list);
  }
  const busyUs: Record<ThreadKind, number> = { main: 0, worker: 0, gpu: 0 };
  for (const [key, list] of slices) {
    list.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
    // Nested and back-to-back slices merge into one busy stretch, so a parent and its children count once.
    let from = -Infinity;
    let to = -Infinity;
    const flush = () => { if (to > from) busyUs[kinds.get(key)!] += overlap({ ph: 'X', name: '', pid: 0, tid: 0, ts: from, dur: to - from }, w); };
    for (const e of list) {
      const start = e.ts ?? 0;
      const end = start + (e.dur ?? 0);
      if (start > to) { flush(); from = start; to = end; } else to = Math.max(to, end);
    }
    flush();
  }
  const seconds = (w.to - w.from) / 1e6;
  const rate = (k: ThreadKind) => (seen.has(k) && seconds > 0 ? Math.round((busyUs[k] / 1000 / seconds) * 10) / 10 : null);
  return { mainMsPerS: rate('main'), workerMsPerS: rate('worker'), gpuMsPerS: rate('gpu') };
}

/** Frames the compositor presented vs dropped in `w`, from PipelineReporter; null when the trace has none. Its args field is
 * frame_reporter in Chrome 159 and chrome_frame_reporter in older Chromium (Electron's). */
export function presentedFrames(events: TraceEvent[], w: Window): { presented: number; dropped: number } | null {
  let presented = 0;
  let dropped = 0;
  let any = false;
  for (const e of events) {
    if (e.name !== 'PipelineReporter' || e.ts === undefined || e.ts < w.from || e.ts >= w.to) continue;
    const state = ((e.args?.frame_reporter ?? e.args?.chrome_frame_reporter) as { state?: string } | undefined)?.state;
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

/** After a mousedown: the stretch where its main-thread work (hit test, :active/:focus style, repaint) can delay a frame. */
const CLICK_NEAR_US = 250_000;
/** A gap between two FireAnimationFrame of one worker longer than this is "no play running", not a slow frame. */
const PLAYING_GAP_US = 150_000;
const pct = (xs: number[], p: number) => (xs.length ? xs[Math.min(xs.length - 1, Math.floor(xs.length * p))]! : null);

/**
 * click: what a click on empty page (no handler of ours) costs and whether it reaches the worker's frames. Clicks are the main
 * thread's mousedown EventDispatch slices; "near" = the CLICK_NEAR_US after one, "far" = away from every click by more than that
 * (and 100 ms before). Compares, near vs far: the gaps between one worker's FireAnimationFrame (its rAF ticks, so a held-back
 * tick shows as a wider gap), dropped frames (PipelineReporter), the main thread's busy ms and its Paint slices.
 */
export function clickImpact(events: TraceEvent[], w: Window): Record<string, number | null> | null {
  const names = new Map<string, string>();
  for (const e of events) if (e.ph === 'M' && e.name === 'thread_name') names.set(`${e.pid}:${e.tid}`, String(e.args?.name ?? ''));
  const thread = (e: TraceEvent) => names.get(`${e.pid}:${e.tid}`);
  const inW = (e: TraceEvent) => e.ts !== undefined && e.ts >= w.from && e.ts < w.to;
  const clicks = events.filter((e) => e.name === 'EventDispatch' && inW(e) && thread(e) === 'CrRendererMain'
    && (e.args?.data as { type?: string } | undefined)?.type === 'mousedown').map((e) => e.ts!).sort((a, b) => a - b)
    // One click dispatches mousedown more than once (nested EventDispatch): the first in each 50 ms is the click.
    .filter((t, i, all) => i === 0 || t - all[i - 1]! >= 50_000);
  if (clicks.length === 0) return null;
  const near = (t: number) => clicks.some((c) => t >= c && t < c + CLICK_NEAR_US);
  const far = (t: number) => clicks.every((c) => t < c - 100_000 || t >= c + CLICK_NEAR_US);

  const ticks = new Map<string, number[]>();
  for (const e of events) {
    if (e.ph !== 'X' || e.name !== 'FireAnimationFrame' || !inW(e) || thread(e) !== 'DedicatedWorker thread') continue;
    const key = `${e.pid}:${e.tid}`;
    ticks.set(key, [...(ticks.get(key) ?? []), e.ts!]);
  }
  const gapsNear: number[] = [];
  const gapsFar: number[] = [];
  for (const all of ticks.values()) {
    all.sort((a, b) => a - b);
    // Every play has its own rAF callback, so one worker frame is several FireAnimationFrame slices: within 4 ms = one tick.
    const ts: number[] = [];
    for (const t of all) if (ts.length === 0 || t - ts.at(-1)! >= 4_000) ts.push(t);
    for (let i = 1; i < ts.length; i++) {
      const gap = ts[i]! - ts[i - 1]!;
      if (gap > PLAYING_GAP_US) continue;
      // A gap counts as near when a click falls inside it or just before its end (the tick it held back).
      if (clicks.some((c) => c < ts[i]! && c + CLICK_NEAR_US > ts[i - 1]!)) gapsNear.push(gap / 1000);
      else if (far(ts[i - 1]!) && far(ts[i]!)) gapsFar.push(gap / 1000);
    }
  }
  gapsNear.sort((a, b) => a - b);
  gapsFar.sort((a, b) => a - b);

  const frames = { near: [0, 0], far: [0, 0] };
  for (const e of events) {
    if (e.name !== 'PipelineReporter' || !inW(e)) continue;
    const state = ((e.args?.frame_reporter ?? e.args?.chrome_frame_reporter) as { state?: string } | undefined)?.state;
    const dropped = state === 'STATE_DROPPED' ? 1 : state?.startsWith('STATE_PRESENTED') ? 0 : null;
    if (dropped === null) continue;
    const side = near(e.ts!) ? frames.near : far(e.ts!) ? frames.far : null;
    if (side) { side[0]! += 1; side[1]! += dropped; }
  }
  const droppedPct = ([n, d]: number[]) => (n! > 0 ? r1((d! / n!) * 100) : null);

  // Main-thread busy ms in the CLICK_NEAR_US after each click vs the same length far from clicks (from the far rate).
  const mainNear = clicks.map((c) => busyByThread(events, { from: c, to: c + CLICK_NEAR_US }).mainMsPerS ?? 0).map((perS) => (perS * CLICK_NEAR_US) / 1e6);
  const farWindows: Window[] = [];
  let from = w.from;
  for (const c of clicks) {
    if (c - 100_000 > from) farWindows.push({ from, to: c - 100_000 });
    from = Math.max(from, c + CLICK_NEAR_US);
  }
  if (w.to > from) farWindows.push({ from, to: w.to });
  let farBusy = 0;
  let farUs = 0;
  for (const fw of farWindows) {
    farBusy += ((busyByThread(events, fw).mainMsPerS ?? 0) * (fw.to - fw.from)) / 1e6;
    farUs += fw.to - fw.from;
  }
  const paintTimes = events.filter((e) => e.ph === 'X' && e.name === 'Paint' && thread(e) === 'CrRendererMain' && inW(e)).map((e) => e.ts!);
  const paintsNear = paintTimes.filter(near).length;
  const paintsFar = paintTimes.filter(far).length;

  return {
    clicks: clicks.length,
    workerGapP50Near: pct(gapsNear, 0.5), workerGapP50Far: pct(gapsFar, 0.5),
    workerGapP95Near: pct(gapsNear, 0.95), workerGapP95Far: pct(gapsFar, 0.95),
    workerGapMaxNear: gapsNear.length ? r1(gapsNear.at(-1)!) : null, workerGapMaxFar: gapsFar.length ? r1(gapsFar.at(-1)!) : null,
    workerGapsNear: gapsNear.length, workerGapsFar: gapsFar.length,
    droppedPctNear: droppedPct(frames.near), droppedPctFar: droppedPct(frames.far),
    mainMsPerClick: r1(mainNear.reduce((a, b) => a + b, 0) / clicks.length),
    mainMsSameSpanFar: farUs > 0 ? r1((farBusy / farUs) * CLICK_NEAR_US) : null,
    paintsPerClick: r1(paintsNear / clicks.length),
    paintsSameSpanFar: farUs > 0 ? r1((paintsFar / farUs) * CLICK_NEAR_US) : null,
  };
}

export interface PerfSample {
  event: 'perf.sample';
  ts_client: { wall: number };
  /** The main process's sample (main-perf.ts) has cpu per process kind; the page's own perf.sample (fps) has none. */
  cpu?: Record<string, number>;
  /** Working set of all the app's processes, MB (shared pages counted once per process: reads high). */
  mem_mb?: number;
  /** Real memory of all the app's processes (macOS phys_footprint), MB, and by process kind. */
  footprint_mb?: number;
  footprint?: Record<string, number>;
  gpu_util?: number;
  fps?: number;
}

/** The desktop main process's perf.sample events (observe ndjson) whose wall clock falls in [from, to]. */
export function perfSamplesIn(ndjson: string, from: number, to: number): PerfSample[] {
  const out: PerfSample[] = [];
  for (const line of ndjson.split('\n')) pushPerfSample(line, from, to, out);
  return out;
}

/** perfSamplesIn over a file, read in chunks: one observe log serves the whole bench run and the KR noise grows it past
 * 1 GB, larger than one Node string (512 MB), so reading it whole failed every desktop run after the first hour. */
export function perfSamplesInFile(file: string, from: number, to: number, chunkBytes = 8 << 20): PerfSample[] {
  const out: PerfSample[] = [];
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(chunkBytes);
    const decoder = new StringDecoder('utf8');
    let rest = '';
    for (let n; (n = readSync(fd, buf, 0, chunkBytes, null)) > 0;) {
      const lines = (rest + decoder.write(buf.subarray(0, n))).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) pushPerfSample(line, from, to, out);
    }
    pushPerfSample(rest + decoder.end(), from, to, out);
  } finally {
    closeSync(fd);
  }
  return out;
}

function pushPerfSample(line: string, from: number, to: number, out: PerfSample[]): void {
  // Most lines are other events (react.verify, ui.recv under noise): skip them before parsing.
  if (!line.includes('perf.sample')) return;
  try {
    const e = JSON.parse(line) as PerfSample;
    if (e.event === 'perf.sample' && e.ts_client?.wall >= from && e.ts_client.wall <= to) out.push(e);
  } catch {
    // a torn last line
  }
}

/** p95 of input durations and INP (the worst one, as Chrome's INP for fewer than 50 interactions); null without inputs. */
export function inputSummary(inputs: { duration: number }[]): { inputP95: number | null; inp: number | null } {
  if (inputs.length === 0) return { inputP95: null, inp: null };
  const d = inputs.map((x) => x.duration).sort((a, b) => a - b);
  return { inputP95: d[Math.min(d.length - 1, Math.floor(d.length * 0.95))]!, inp: d[d.length - 1]! };
}

/** What one bench run read from the page, the trace and the observe log; summarizeRun turns it into the report's measures. */
export interface RawRun {
  target: 'web' | 'desktop';
  /** rAF fps of each 1 s window of the run. */
  fps: number[];
  longTasks: number;
  plays: { at: number; result: { outcome: string; frames: number; ms: number; framesUnmeasured?: true; frameTimes?: number[]; firstPlay?: boolean } }[];
  inputs: { at: number; duration: number }[];
  trace: { events: TraceEvent[]; from: number; to: number } | null;
  memory: { heapUsedMb: number | null; domNodes: number | null; canvases: number }[];
  /** One memory dump of every process, taken right after the window (probes.dumpMemory); null when it failed, absent when not asked. */
  memoryDump?: MemoryDump | null;
  perf: PerfSample[];
  interact: Record<string, unknown>[];
  cache: unknown;
  /** One instant on both clocks (a performance.mark seen in the trace): maps page ms to trace µs. */
  markUs?: { trace: number; page: number };
}

export type Measures = Record<string, number | null> & { cache?: unknown };
const MIN_PLAY_MS = 300;
const r1 = (n: number) => Math.round(n * 10) / 10;
const maxOf = (xs: (number | null)[]) => { const v = xs.filter((x): x is number => x !== null); return v.length ? Math.max(...v) : null; };

const rates = (plays: RawRun['plays'], minMs: number): number[] =>
  plays.filter((p) => p.result.ms >= minMs && !p.result.framesUnmeasured).map((p) => p.result.frames / (p.result.ms / 1000)).sort((a, b) => a - b);
const playRate = (plays: RawRun['plays']): number | null => {
  const r = rates(plays, MIN_PLAY_MS);
  return r.length ? r1(r[0]!) : null;
};
// A play stopped after a few frames (its bar closed, another bar opened) has a frames/ms that mostly measures how soon the stop
// came, not how fast frames were drawn. p10 is taken over plays that ran at least LONG_PLAY_MS; the short stops are counted.
const LONG_PLAY_MS = 500;
const playRateP10 = (plays: RawRun['plays']): number | null => {
  const r = rates(plays, LONG_PLAY_MS);
  // Nearest rank: of 10 plays, p10 is the slowest.
  return r.length ? r1(r[Math.max(0, Math.ceil(r.length * 0.1) - 1)]!) : null;
};

export function summarizeRun(raw: RawRun): { measures: Measures; missing: Record<string, string> } {
  const m: Measures = {};
  const missing: Record<string, string> = {};
  const set = (key: string, value: number | null, why: string) => {
    m[key] = value;
    if (value === null) missing[key] = why;
  };

  const fps = [...raw.fps].sort((a, b) => a - b);
  set('pageFpsMin', fps.length ? fps[0]! : null, 'no rAF window');
  set('pageFpsP5', fps.length ? fps[Math.floor(fps.length * 0.05)]! : null, 'no rAF window');
  set('pageFpsAvg', fps.length ? r1(fps.reduce((a, b) => a + b, 0) / fps.length) : null, 'no rAF window');
  const unmeasured = raw.plays.some((p) => p.result.framesUnmeasured);
  set('playFpsMin', playRate(raw.plays), unmeasured ? 'renderer reports no frame count (tlottie): see dropped frames and the trace' : `no play of ${MIN_PLAY_MS} ms or more`);
  set('playFpsP10', playRateP10(raw.plays), unmeasured ? 'renderer reports no frame count (tlottie): see dropped frames and the trace' : `no play of ${LONG_PLAY_MS} ms or more`);
  m.shortStops = raw.plays.filter((p) => p.result.outcome === 'stopped' && p.result.ms < LONG_PLAY_MS).length;

  const frames = raw.trace ? presentedFrames(raw.trace.events, raw.trace) : null;
  set('droppedPct', frames && frames.presented + frames.dropped > 0 ? r1((frames.dropped / (frames.presented + frames.dropped)) * 100) : null,
    raw.trace ? 'trace has no frame reporter' : 'no trace');
  const busy = raw.trace ? busyByThread(raw.trace.events, raw.trace) : { mainMsPerS: null, workerMsPerS: null, gpuMsPerS: null };
  set('mainMsPerS', busy.mainMsPerS, raw.trace ? 'no renderer main thread in the trace' : 'no trace');
  set('workerMsPerS', busy.workerMsPerS, raw.trace ? 'no dedicated worker in the trace (this kind starts none)' : 'no trace');
  set('gpuMsPerS', busy.gpuMsPerS, raw.trace ? 'no GPU/compositor thread in the trace' : 'no trace');

  const main = raw.perf.filter((p) => p.cpu !== undefined);
  const gpu = main.map((p) => p.gpu_util).filter((x): x is number => x !== undefined);
  set('gpuPct', raw.target === 'desktop' && gpu.length ? r1(gpu.reduce((a, b) => a + b, 0) / gpu.length) : null,
    raw.target === 'desktop' ? 'no gpu_util sample (CHAT_OBSERVE collector)' : 'desktop only (macOS ioreg)');
  const ws = main.map((p) => p.mem_mb ?? null);
  set('workingSetMb', raw.target === 'desktop' ? maxOf(ws) : null, raw.target === 'desktop' ? 'no perf.sample (CHAT_OBSERVE collector)' : 'desktop only (getAppMetrics)');

  const fp = main.map((p) => p.footprint_mb ?? null);
  set('footprintPeakMb', raw.target === 'desktop' ? maxOf(fp) : null, raw.target === 'desktop' ? 'no footprint_mb sample (macOS footprint, CHAT_OBSERVE collector)' : 'desktop only (macOS footprint)');
  const fpRenderer = main.map((p) => p.footprint?.renderer ?? null);
  set('rendererFootprintPeakMb', raw.target === 'desktop' ? maxOf(fpRenderer) : null, raw.target === 'desktop' ? 'no footprint sample' : 'desktop only (macOS footprint)');

  // The end-of-window dump: every process and every worker isolate, web and desktop alike.
  const dump = raw.memoryDump;
  const noDump = dump === undefined ? 'memory dump not taken' : 'memory dump failed (memory-infra trace)';
  set('footprintMb', dump?.footprintMb ?? null, noDump);
  set('rendererFootprintMb', dump?.rendererFootprintMb ?? null, noDump);
  set('gpuFootprintMb', dump?.gpuFootprintMb ?? null, noDump);
  set('v8MainMb', dump?.v8MainMb ?? null, dump ? 'no V8 heap of the page in the dump' : noDump);
  set('v8WorkersMb', dump?.v8WorkersMb ?? null, dump ? 'no worker isolate (this kind starts none)' : noDump);
  set('workerIsolates', dump?.workerIsolates ?? null, noDump);
  set('arrayBufferMb', dump?.arrayBufferMb ?? null, dump ? 'no array_buffer partition in the dump' : noDump);

  set('heapPeakMb', maxOf(raw.memory.map((x) => x.heapUsedMb)), 'CDP Performance.getMetrics failed');
  set('domPeak', maxOf(raw.memory.map((x) => x.domNodes)), 'CDP Performance.getMetrics failed');
  set('canvasPeak', maxOf(raw.memory.map((x) => x.canvases)), 'no memory sample');

  const input = inputSummary(raw.inputs);
  set('inputP95', input.inputP95, 'no input in this scenario');
  set('inp', input.inp, 'no input in this scenario');
  m.longTasks = raw.longTasks;

  const freezes = raw.plays.map((p) => (p.result.frameTimes ? freezeDuringInput(p.result.frameTimes, raw.inputs) : null)).filter((x) => x !== null);
  const why = raw.inputs.length === 0 ? 'no input in this scenario' : 'no main-thread frame times (worker kinds draw on their own clock)';
  set('maxFreezeMs', freezes.length ? Math.max(...freezes.map((f) => f.maxGapMs)) : null, why);
  set('framesLost', freezes.length ? freezes.reduce((a, f) => a + f.framesLost, 0) : null, why);

  const latencies = raw.interact.filter((e) => e.event === 'interact.stop' && e.reason === 'tap').map((e) => {
    const at = Number(e.at);
    const before = raw.inputs.filter((x) => x.at <= at).map((x) => at - x.at);
    return before.length ? Math.min(...before) : null;
  }).filter((x): x is number => x !== null).sort((a, b) => a - b);
  const mid = latencies.length / 2;
  set('abortLatencyMs', latencies.length ? r1(latencies.length % 2 ? latencies[Math.floor(mid)]! : (latencies[mid - 1]! + latencies[mid]!) / 2) : null,
    'no tap stopped a play (policy off, or no tap on a playing reaction)');

  // Abort by interaction: how much main + worker CPU falls in the second after the first tap stop vs the second before.
  const firstStop = raw.interact.find((e) => e.event === 'interact.stop' && e.reason === 'tap');
  if (firstStop && raw.trace && raw.markUs) {
    const t = raw.markUs.trace + (Number(firstStop.at) - raw.markUs.page) * 1000;
    const cpu = (w: Window) => { const b = busyByThread(raw.trace!.events, w); return (b.mainMsPerS ?? 0) + (b.workerMsPerS ?? 0); };
    set('cpuDropMsPerS', r1(cpu({ from: t - 1e6, to: t }) - cpu({ from: t, to: t + 1e6 })), '');
  } else {
    set('cpuDropMsPerS', null, !firstStop ? 'no tap stopped a play' : 'no trace or no clock mark in it');
  }

  if (raw.plays.some((p) => p.result.firstPlay !== undefined)) {
    set('firstPlay', playRate(raw.plays.filter((p) => p.result.firstPlay === true)), 'no first play in the run');
    set('repeatPlay', playRate(raw.plays.filter((p) => p.result.firstPlay === false)), 'no repeat play in the run');
  }
  if (raw.cache !== null && raw.cache !== undefined) m.cache = raw.cache;
  return { measures: m, missing };
}
