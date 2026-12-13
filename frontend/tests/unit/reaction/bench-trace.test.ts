import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { busyByThread, clickImpact, freezeDuringInput, inputSummary, perfSamplesIn, perfSamplesInFile, presentedFrames, summarizeRun, type RawRun, type TraceEvent } from '../../helpers/reaction/bench-measures';

const trace = JSON.parse(readFileSync(path.join(__dirname, 'fixtures/trace-small.json'), 'utf8')) as { traceEvents: TraceEvent[] };
const WINDOW = { from: 0, to: 2_000_000 };

describe('busyByThread', () => {
  it('sums each thread kind\'s busy time over the window, in ms per second', () => {
    expect(busyByThread(trace.traceEvents, WINDOW)).toEqual({ mainMsPerS: 150, workerMsPerS: 300, gpuMsPerS: 20 });
  });

  it('counts work outside RunTask (worker rAF: FireAnimationFrame) and nested slices once', () => {
    const meta = { ph: 'M', name: 'thread_name', pid: 1, tid: 9, args: { name: 'DedicatedWorker thread' } };
    const x = (name: string, ts: number, dur: number) => ({ ph: 'X', name, pid: 1, tid: 9, ts, dur });
    const events = [meta, x('FireAnimationFrame', 0, 100_000), x('FunctionCall', 10_000, 50_000), x('GpuChannelHost::VerifyFlush', 100_000, 20_000),
      x('ThreadControllerImpl::RunTask', 500_000, 30_000)];
    expect(busyByThread(events, { from: 0, to: 1_000_000 }).workerMsPerS).toBe(150);
  });

  it('a trace without a GPU thread gives null (missing), not 0', () => {
    const noGpu = trace.traceEvents.filter((e) => e.tid !== 3);
    expect(busyByThread(noGpu, WINDOW).gpuMsPerS).toBeNull();
  });
});

describe('presentedFrames', () => {
  it('counts presented and dropped frames from PipelineReporter', () => {
    expect(presentedFrames(trace.traceEvents, WINDOW)).toEqual({ presented: 9, dropped: 1 });
  });
  it('null when the trace has no frame reporter', () => {
    expect(presentedFrames([], WINDOW)).toBeNull();
  });
});

describe('freezeDuringInput', () => {
  it('the longest gap between drawn frames that overlaps an input, and the frames it lost', () => {
    expect(freezeDuringInput([0, 16, 33, 200, 216], [{ at: 40, duration: 20 }])).toEqual({ maxGapMs: 167, framesLost: 9 });
  });
  it('no frames → null', () => {
    expect(freezeDuringInput([], [{ at: 40, duration: 20 }])).toBeNull();
  });
});

describe('perfSamplesIn', () => {
  it('keeps the perf.sample events inside the wall-clock window', () => {
    const lines = [
      { event: 'perf.sample', ts_client: { wall: 999 }, cpu: { renderer: 10 } },
      { event: 'perf.sample', ts_client: { wall: 1500 }, cpu: { renderer: 20 }, gpu_util: 30 },
      { event: 'anim.end', ts_client: { wall: 1600 } },
      { event: 'perf.sample', ts_client: { wall: 2001 }, cpu: { renderer: 40 } },
    ].map((l) => JSON.stringify(l)).join('\n');
    expect(perfSamplesIn(lines, 1000, 2000)).toEqual([{ event: 'perf.sample', ts_client: { wall: 1500 }, cpu: { renderer: 20 }, gpu_util: 30 }]);
  });

  it('reads a file in chunks with the same result, lines split across chunks and a torn last line', () => {
    const lines = [
      { event: 'perf.sample', ts_client: { wall: 999 }, cpu: { renderer: 10 } },
      { event: 'react.verify', ts_client: { wall: 1200 }, note: 'é perf.sample in text' },
      { event: 'perf.sample', ts_client: { wall: 1500 }, cpu: { renderer: 20 }, gpu_util: 30 },
      { event: 'perf.sample', ts_client: { wall: 1900 }, mem_mb: 12 },
    ].map((l) => JSON.stringify(l)).join('\n');
    const dir = mkdtempSync(path.join(tmpdir(), 'perf-'));
    const file = path.join(dir, 'obs.ndjson');
    writeFileSync(file, `${lines}\n{"event":"perf.sam`);
    try {
      expect(perfSamplesInFile(file, 1000, 2000, 7)).toEqual(perfSamplesIn(lines, 1000, 2000));
      expect(perfSamplesInFile(file, 1000, 2000, 7)).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('inputSummary', () => {
  it('p95 and the worst input duration; null without inputs', () => {
    const inputs = Array.from({ length: 20 }, (_, i) => ({ duration: (i + 1) * 10 }));
    expect(inputSummary(inputs)).toEqual({ inputP95: 200, inp: 200 });
    expect(inputSummary(inputs.slice(0, 19))).toEqual({ inputP95: 190, inp: 190 });
    expect(inputSummary([])).toEqual({ inputP95: null, inp: null });
  });
});

describe('summarizeRun', () => {
  const base: RawRun = {
    target: 'web', fps: [60, 58, 59, 61, 55], longTasks: 1,
    plays: [
      { at: 0, result: { outcome: 'stopped', frames: 118, ms: 2000, frameTimes: [0, 16, 33, 200, 216] } },
      { at: 0, result: { outcome: 'ended', frames: 10, ms: 100 } }, // shorter than 300 ms: not a rate
    ],
    inputs: [{ at: 40, duration: 20 }],
    trace: { events: trace.traceEvents, from: 0, to: 2_000_000 },
    memory: [{ heapUsedMb: 40, domNodes: 900, canvases: 3 }, { heapUsedMb: 52, domNodes: 1000, canvases: 8 }],
    perf: [], interact: [], cache: null,
  };

  it('fills every measure it can and says why the others are missing (never 0)', () => {
    const { measures, missing } = summarizeRun(base);
    expect(measures).toMatchObject({
      pageFpsMin: 55, pageFpsAvg: 58.6, playFpsMin: 59, droppedPct: 10, mainMsPerS: 150, workerMsPerS: 300, gpuMsPerS: 20,
      heapPeakMb: 52, domPeak: 1000, canvasPeak: 8, inputP95: 20, inp: 20, longTasks: 1, maxFreezeMs: 167, framesLost: 9,
    });
    expect(measures.gpuPct).toBeNull();
    expect(missing.gpuPct).toMatch(/desktop/);
    expect(measures.workingSetMb).toBeNull();
    expect(measures.abortLatencyMs).toBeNull();
  });

  it('play fps p10 counts only plays that ran 500 ms or more; plays stopped under 500 ms are counted as cut short', () => {
    const plays: RawRun['plays'] = [
      ...Array.from({ length: 9 }, () => ({ at: 0, result: { outcome: 'stopped' as const, frames: 60, ms: 1000 } })),
      { at: 0, result: { outcome: 'ended', frames: 40, ms: 1000 } },
      // A hover loop restarted after a few frames: ~29 fps by frames/ms, but it says nothing of the draw rate.
      { at: 0, result: { outcome: 'stopped', frames: 5, ms: 172 } },
      { at: 0, result: { outcome: 'stopped', frames: 9, ms: 320 } },
      { at: 0, result: { outcome: 'ended', frames: 12, ms: 200 } },
    ];
    const { measures } = summarizeRun({ ...base, plays });
    expect(measures.playFpsP10).toBe(40);
    expect(measures.playFpsMin).toBe(28.1);
    expect(measures.shortStops).toBe(2);
  });

  it('no play of 500 ms: p10 missing with the reason', () => {
    const { measures, missing } = summarizeRun({ ...base, plays: [{ at: 0, result: { outcome: 'stopped', frames: 20, ms: 400 } }] });
    expect(measures.playFpsP10).toBeNull();
    expect(missing.playFpsP10).toMatch(/500 ms/);
    expect(measures.shortStops).toBe(1);
  });

  it('a renderer that cannot count frames: play fps missing with the reason', () => {
    const { measures, missing } = summarizeRun({ ...base, plays: [{ at: 0, result: { outcome: 'ended', frames: 0, ms: 2000, framesUnmeasured: true } }] });
    expect(measures.playFpsMin).toBeNull();
    expect(missing.playFpsMin).toMatch(/no frame count/);
    expect(measures.maxFreezeMs).toBeNull();
  });

  it('desktop: GPU % is the mean of gpu_util, working set the peak mem_mb; the page\'s own perf.sample (no cpu) is ignored', () => {
    const perf = [
      { event: 'perf.sample' as const, ts_client: { wall: 1 }, cpu: { main: 1, renderer: 9, gpu: 3, workers: 2 }, gpu_util: 20, mem_mb: 350 },
      { event: 'perf.sample' as const, ts_client: { wall: 2 }, cpu: { main: 1, renderer: 9, gpu: 3, workers: 2 }, gpu_util: 40, mem_mb: 410 },
      { event: 'perf.sample' as const, ts_client: { wall: 2 }, fps: 60, mem_mb: 9999 },
    ];
    expect(summarizeRun({ ...base, target: 'desktop', perf }).measures).toMatchObject({ gpuPct: 30, workingSetMb: 410 });
  });

  it('desktop: footprint peak is the highest footprint_mb, and its renderer part; web has none (says why)', () => {
    const perf = [
      { event: 'perf.sample' as const, ts_client: { wall: 1 }, cpu: { main: 1 }, footprint_mb: 600, footprint: { renderer: 280 } },
      { event: 'perf.sample' as const, ts_client: { wall: 2 }, cpu: { main: 1 }, footprint_mb: 640, footprint: { renderer: 300 } },
    ];
    expect(summarizeRun({ ...base, target: 'desktop', perf }).measures).toMatchObject({ footprintPeakMb: 640, rendererFootprintPeakMb: 300 });
    const web = summarizeRun({ ...base, perf });
    expect(web.measures.footprintPeakMb).toBeNull();
    expect(web.missing.footprintPeakMb).toMatch(/desktop only/);
  });

  it('the end-of-window memory dump fills footprint and worker heap on web and desktop; not taken or failed says which', () => {
    const memoryDump = { footprintMb: 155, rendererFootprintMb: 120, gpuFootprintMb: 13, browserFootprintMb: 16, v8MainMb: 20, v8WorkersMb: 48, workerIsolates: 2, blinkMb: 3, arrayBufferMb: 30 };
    expect(summarizeRun({ ...base, memoryDump }).measures).toMatchObject({
      footprintMb: 155, rendererFootprintMb: 120, gpuFootprintMb: 13, v8MainMb: 20, v8WorkersMb: 48, workerIsolates: 2, arrayBufferMb: 30,
    });
    const noWorkers = summarizeRun({ ...base, memoryDump: { ...memoryDump, v8WorkersMb: null, workerIsolates: 0 } });
    expect(noWorkers.measures).toMatchObject({ v8WorkersMb: null, workerIsolates: 0 });
    expect(noWorkers.missing.v8WorkersMb).toMatch(/no worker isolate/);
    expect(summarizeRun(base).missing.footprintMb).toMatch(/not taken/);
    expect(summarizeRun({ ...base, memoryDump: null }).missing.footprintMb).toMatch(/failed/);
  });

  it('abort latency: median time from the tap to the stop', () => {
    const interact = [{ event: 'interact.stop', reason: 'tap', at: 105 }, { event: 'interact.stop', reason: 'tap', at: 510 }, { event: 'interact.stop', reason: 'offscreen', at: 900 }];
    const inputs = [{ at: 100, duration: 30 }, { at: 500, duration: 30 }];
    expect(summarizeRun({ ...base, inputs, interact }).measures.abortLatencyMs).toBe(7.5);
  });

  it('cached-blit-shared: first-play and repeat-play rates apart', () => {
    const plays = [
      { at: 0, result: { outcome: 'stopped' as const, frames: 50, ms: 1000, firstPlay: true } },
      { at: 0, result: { outcome: 'stopped' as const, frames: 60, ms: 1000, firstPlay: false } },
    ];
    expect(summarizeRun({ ...base, plays }).measures).toMatchObject({ firstPlay: 50, repeatPlay: 60 });
  });
});

describe('cpuDrop', () => {
  it('main + worker busy in the 1 s before the first tap stop minus the 1 s after (page clock mapped by the mark)', () => {
    // fixture: main 50 ms at 0.10 s + 150 ms at 1.0 s; worker 400 ms at 0 s + 200 ms at 1.5 s. Mark at trace 0 = page 5000 ms.
    const interact = [{ event: 'interact.stop', reason: 'tap', at: 6000 }];
    const raw = { ...baseRun(), interact, markUs: { trace: 0, page: 5000 } };
    // before [0, 1 s): main 50 + worker 400 = 450; after [1 s, 2 s): main 150 + 100 (clipped) + worker 200 = 450 → 0 ms/s
    expect(summarizeRun(raw).measures.cpuDropMsPerS).toBe(0);
    const later = { ...raw, interact: [{ event: 'interact.stop', reason: 'tap', at: 5500 }] };
    // before [-0.5, 0.5): 50 + 400 = 450; after [0.5, 1.5): 150 + 0 = 150 → 300 ms/s fall
    expect(summarizeRun(later).measures.cpuDropMsPerS).toBe(300);
  });

  it('missing without a stop or without the mark', () => {
    expect(summarizeRun(baseRun()).missing.cpuDropMsPerS).toBeDefined();
  });
});

function baseRun(): RawRun {
  return {
    target: 'web', fps: [60], longTasks: 0, plays: [], inputs: [], memory: [], perf: [], interact: [], cache: null,
    trace: { events: trace.traceEvents, from: 0, to: 2_000_000 },
  };
}

describe('clickImpact', () => {
  const meta = (tid: number, name: string) => ({ ph: 'M', name: 'thread_name', pid: 1, tid, args: { name } });
  const x = (tid: number, name: string, ts: number, dur: number, args?: Record<string, unknown>) => ({ ph: 'X', name, pid: 1, tid, ts, dur, ...(args && { args }) });
  // A worker ticking every 16 ms, the tick after 944 ms held back to 1026 ms by a click at 1 s; the main thread busy 20 ms on the click.
  const ticks = [...Array.from({ length: 60 }, (_, i) => i * 16_000), 1_026_000, ...Array.from({ length: 40 }, (_, i) => 1_026_000 + (i + 1) * 16_000)];
  const events: TraceEvent[] = [
    meta(1, 'CrRendererMain'), meta(9, 'DedicatedWorker thread'),
    x(1, 'EventDispatch', 1_000_000, 1_000, { data: { type: 'mousedown' } }), x(1, 'RunTask', 1_000_000, 20_000), x(1, 'Paint', 1_010_000, 3_000),
    ...ticks.map((t) => x(9, 'FireAnimationFrame', t, 2_000)),
  ];
  it('compares worker tick gaps and main-thread work near a click with far from it', () => {
    const r = clickImpact(events, { from: 0, to: 2_000_000 })!;
    expect(r.clicks).toBe(1);
    expect(r.workerGapMaxNear).toBe(82);
    expect(r.workerGapMaxFar).toBe(16);
    expect(r.mainMsPerClick).toBe(20);
    expect(r.mainMsSameSpanFar).toBe(0);
    expect(r.paintsPerClick).toBe(1);
    expect(r.paintsSameSpanFar).toBe(0);
  });
  it('one worker frame of several plays (rAF callbacks within 4 ms) is one tick; a doubled mousedown is one click', () => {
    const extra = [...ticks.map((t) => x(9, 'FireAnimationFrame', t + 1_000, 500)), x(1, 'EventDispatch', 1_000_500, 300, { data: { type: 'mousedown' } })];
    const r = clickImpact([...events, ...extra], { from: 0, to: 2_000_000 })!;
    expect(r.clicks).toBe(1);
    expect(r.workerGapP50Far).toBe(16);
    expect(r.workerGapMaxNear).toBe(82);
  });
  it('null when the trace has no click', () => {
    expect(clickImpact(events.filter((e) => e.name !== 'EventDispatch'), { from: 0, to: 2_000_000 })).toBeNull();
  });
});
