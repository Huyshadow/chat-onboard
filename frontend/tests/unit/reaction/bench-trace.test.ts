import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { busyByThread, freezeDuringInput, inputSummary, perfSamplesIn, presentedFrames, type TraceEvent } from '../../helpers/reaction/bench-measures';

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
