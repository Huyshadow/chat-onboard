import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { busyByThread, freezeDuringInput, inputSummary, perfSamplesIn, presentedFrames, summarizeRun, type RawRun, type TraceEvent } from '../../helpers/reaction/bench-measures';

const trace = JSON.parse(readFileSync(path.join(__dirname, 'fixtures/trace-small.json'), 'utf8')) as { traceEvents: TraceEvent[] };
const WINDOW = { from: 0, to: 2_000_000 };

describe('busyByThread', () => {
  it('sums top-level RunTask per thread kind over the window, in ms per second', () => {
    expect(busyByThread(trace.traceEvents, WINDOW)).toEqual({ mainMsPerS: 150, workerMsPerS: 300, gpuMsPerS: 20 });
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

  it('a renderer that cannot count frames: play fps missing with the reason', () => {
    const { measures, missing } = summarizeRun({ ...base, plays: [{ at: 0, result: { outcome: 'ended', frames: 0, ms: 2000, framesUnmeasured: true } }] });
    expect(measures.playFpsMin).toBeNull();
    expect(missing.playFpsMin).toMatch(/no frame count/);
    expect(measures.maxFreezeMs).toBeNull();
  });

  it('desktop: GPU % is the mean of gpu_util, working set the peak sum of mem_mb', () => {
    const perf = [
      { event: 'perf.sample' as const, ts_client: { wall: 1 }, gpu_util: 20, mem_mb: { browser: 100, renderer: 200, gpu: 50 } },
      { event: 'perf.sample' as const, ts_client: { wall: 2 }, gpu_util: 40, mem_mb: { browser: 100, renderer: 260, gpu: 50 } },
    ];
    expect(summarizeRun({ ...base, target: 'desktop', perf }).measures).toMatchObject({ gpuPct: 30, workingSetMb: 410 });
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
