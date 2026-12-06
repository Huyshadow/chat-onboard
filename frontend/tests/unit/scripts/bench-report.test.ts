import { describe, expect, it } from 'vitest';
import { buildRunList, pickWorkers, renderReport, type BenchResult } from '../../../scripts/bench/report.mjs';

const sweepRow = (workers: number, fps: (number | null)[], cpu = 100, mem = 50): BenchResult[] => fps.map((f, i) => ({
  runId: `thorvg-worker-w${workers}-web-load-r${i + 1}`, kind: 'thorvg-worker', workers, target: 'web', scenario: 'load', repeat: i + 1, status: 'ok',
  startedAt: 0, durationMs: 30_000, measures: { playFpsMin: f, mainMsPerS: cpu / 2, workerMsPerS: cpu / 2, heapPeakMb: mem }, missing: {},
}));

describe('buildRunList', () => {
  it('300 sweep runs, 210 kind runs, 21 KR1 runs, in a fixed order', () => {
    const all = buildRunList({ repeats: 3 });
    expect(all.filter((r) => r.part === 'sweep')).toHaveLength(300);
    expect(all.filter((r) => r.part === 'kinds')).toHaveLength(210);
    expect(all.filter((r) => r.part === 'kr1')).toHaveLength(21);
    expect(all[0]).toMatchObject({ part: 'sweep', kind: 'thorvg-worker', workers: 0, target: 'web', scenario: 'load', repeat: 1 });
    expect(new Set(all.map((r) => r.runId)).size).toBe(all.length);
    expect(all.some((r) => r.kind === 'tlottie' && r.workers === 0)).toBe(false);
    expect(all.filter((r) => r.scenario === 'abort-on').every((r) => r.env.REACTION_INTERACT_STOP === '1')).toBe(true);
  });

  it('--only and a kind filter narrow it', () => {
    expect(buildRunList({ repeats: 1, only: 'kinds', kinds: ['js-sprite'] })).toHaveLength(10);
  });
});

describe('pickWorkers', () => {
  it('picks the smallest size within 5 % of the best', () => {
    const rows = [...sweepRow(1, [50, 50, 50]), ...sweepRow(2, [59, 59, 59]), ...sweepRow(3, [60, 60, 60]), ...sweepRow(4, [60, 60, 60])];
    expect(pickWorkers(rows)).toEqual([expect.objectContaining({ kind: 'thorvg-worker', target: 'web', picked: 2, topSize: 3 })]);
  });

  it('a smaller size whose spread overlaps the best one wins', () => {
    const rows = [...sweepRow(2, [50, 56, 61]), ...sweepRow(3, [60, 60, 60])];
    expect(pickWorkers(rows)[0]!.picked).toBe(2);
  });

  it('a size with no fps ranks last and is never picked', () => {
    const rows = [...sweepRow(1, [null, null, null]), ...sweepRow(2, [60, 60, 60])];
    expect(pickWorkers(rows)[0]).toMatchObject({ picked: 2, topSize: 2 });
  });
});

describe('renderReport', () => {
  it('keeps a failed run in the run list with its reason, and prints missing values with their reason, never 0', () => {
    const ok: BenchResult = {
      runId: 'tlottie-w2-web-load-r1', kind: 'tlottie', workers: 2, target: 'web', scenario: 'load', repeat: 1, status: 'ok', startedAt: 0, durationMs: 1,
      measures: { pageFpsMin: 58, playFpsMin: null }, missing: { playFpsMin: 'renderer reports no frame count (tlottie)' },
    };
    const failed: BenchResult = { runId: 'js-sprite-w2-web-load-r1', kind: 'js-sprite', workers: 2, target: 'web', scenario: 'load', repeat: 1, status: 'failed', reason: 'picker did not open', startedAt: 0, durationMs: 1 };
    const md = renderReport([ok, failed], { run: 'r1' });
    expect(md).toContain('js-sprite-w2-web-load-r1');
    expect(md).toContain('failed: picker did not open');
    expect(md).toContain('missing (renderer reports no frame count (tlottie))');
    expect(md).not.toMatch(/\| 0 \|/);
  });
});

describe('renderReport conditions', () => {
  it('states the noise mode and CPU throttle the runs used', () => {
    const r = { runId: 'kinds-thorvg-worker-w2-web-load-r1', kind: 'thorvg-worker', workers: 2, target: 'web', scenario: 'load', repeat: 1, status: 'ok' as const, startedAt: 0, durationMs: 1, measures: {}, missing: {}, conditions: { noise: 'heavy', cpuThrottle: 4 } };
    expect(renderReport([r], { run: 'x' })).toContain('Conditions: noise heavy, CPU ×4');
  });
});
