import { describe, expect, it } from 'vitest';
import { buildRunList, checkGate, pickWorkers, renderReport, type BenchResult } from '../../../scripts/bench/report.mjs';

const sweepRow = (workers: number, fps: (number | null)[], cpu = 100, mem = 50): BenchResult[] => fps.map((f, i) => ({
  runId: `thorvg-worker-w${workers}-web-load-r${i + 1}`, kind: 'thorvg-worker', workers, target: 'web', scenario: 'load', repeat: i + 1, status: 'ok',
  startedAt: 0, durationMs: 30_000, measures: { playFpsMin: f, mainMsPerS: cpu / 2, workerMsPerS: cpu / 2, heapPeakMb: mem }, missing: {},
}));

describe('buildRunList', () => {
  it('498 sweep runs, 300 kind runs, 30 KR1 runs, in a fixed order', () => {
    const all = buildRunList({ repeats: 3 });
    expect(all.filter((r) => r.part === 'sweep')).toHaveLength(498);
    expect(all.filter((r) => r.part === 'kinds')).toHaveLength(300);
    expect(all.filter((r) => r.part === 'kr1')).toHaveLength(30);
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

  it('says what drew each target: the GPU the run read, or SwiftShader', () => {
    const r = { runId: 'kinds-thorvg-worker-w2-web-load-r1', kind: 'thorvg-worker', workers: 2, target: 'web', scenario: 'load', repeat: 1, status: 'ok' as const, startedAt: 0, durationMs: 1, measures: {}, missing: {},
      conditions: { noise: 'heavy', cpuThrottle: 4, gpu: 'ANGLE Metal Renderer: Apple M1' } };
    expect(renderReport([r], { run: 'x' })).toContain('Drawn by: web ANGLE Metal Renderer: Apple M1.');
  });
});

describe('checkGate', () => {
  const run = (kind: string, target: string, repeat: number, measures: Record<string, number>): BenchResult => ({
    runId: `gate-${kind}-w2-${target}-interaction-r${repeat}`, kind, workers: 2, target, scenario: 'interaction', repeat, status: 'ok',
    startedAt: 0, durationMs: 1, measures, missing: {}, conditions: { noise: 'heavy', cpuThrottle: 4 },
  });
  // The 6 Dec heavy-x4 medians: worker vs main thread.
  const worker = { desktop: { playFpsMin: 59, pageFpsMin: 46, longTasks: 1, inp: 88, heapPeakMb: 30 }, web: { playFpsMin: 27, pageFpsMin: 33, longTasks: 1, inp: 88, heapPeakMb: 31 } };
  const main = { desktop: { playFpsMin: 49, pageFpsMin: 28, longTasks: 35, inp: 144, heapPeakMb: 40 }, web: { playFpsMin: 33, pageFpsMin: 26, longTasks: 28, inp: 136, heapPeakMb: 28 } };
  const session = (w = worker, m = main) => ['desktop', 'web'].flatMap((t) => [1, 2, 3].flatMap((i) => [run('thorvg-main', t, i, m[t as 'web']), run('thorvg-worker', t, i, w[t as 'web'])]));

  it('passes when the worker beats thorvg-main from the same session and keeps its absolute floors', () => {
    const g = checkGate(session());
    expect(g.pass).toBe(true);
    expect(g.checks.filter((c) => c.target === 'desktop').map((c) => c.key)).toEqual(['playFpsMin', 'heapPeakMb', 'longTasks', 'inp', 'pageFpsMin']);
    expect(g.checks.find((c) => c.target === 'desktop' && c.key === 'longTasks')).toMatchObject({ value: 1, baseline: 35, limit: 7, op: '<=', pass: true });
  });

  it('a busy machine slows both renderers, so the worker still passes the relative checks', () => {
    const busy = { desktop: { ...worker.desktop, pageFpsMin: 23, inp: 152, longTasks: 5 }, web: { ...worker.web, pageFpsMin: 26, inp: 96 } };
    const busyMain = { desktop: { ...main.desktop, pageFpsMin: 18, inp: 210, longTasks: 48 }, web: { ...main.web, pageFpsMin: 20, inp: 180 } };
    expect(checkGate(session(busy, busyMain)).pass).toBe(true);
  });

  it('fails when the worker loses its lead: as many long tasks as the main thread', () => {
    const regressed = { ...worker, desktop: { ...worker.desktop, longTasks: 30 } };
    const g = checkGate(session(regressed));
    expect(g.pass).toBe(false);
    expect(g.checks.find((c) => c.target === 'desktop' && c.key === 'longTasks')).toMatchObject({ value: 30, limit: 7, pass: false });
  });

  it('a few long tasks are allowed when the main thread has few too', () => {
    const calmMain = { desktop: { ...main.desktop, longTasks: 3 }, web: { ...main.web, longTasks: 2 } };
    const g = checkGate(session({ ...worker, desktop: { ...worker.desktop, longTasks: 2 } }, calmMain));
    expect(g.checks.find((c) => c.target === 'desktop' && c.key === 'longTasks')).toMatchObject({ limit: 2, pass: true });
  });

  it('fails on the median, not on one bad repeat', () => {
    const rs = session();
    const one = rs.find((r) => r.kind === 'thorvg-worker' && r.target === 'desktop' && r.repeat === 1)!;
    one.measures = { ...one.measures, inp: 400 };
    expect(checkGate(rs).pass).toBe(true);
  });

  it('a missing measure, a failed run, no baseline run or the wrong conditions fail the gate with a reason', () => {
    const noInp = session({ ...worker, desktop: { ...worker.desktop, inp: undefined as unknown as number } });
    expect(checkGate(noInp).checks.find((c) => c.key === 'inp' && c.target === 'desktop')).toMatchObject({ pass: false, reason: 'no value' });
    const failed = { ...run('thorvg-worker', 'web', 1, worker.web), status: 'failed' as const, reason: 'picker did not open' };
    expect(checkGate([failed]).problems).toContain('gate-thorvg-worker-w2-web-interaction-r1 failed: picker did not open');
    expect(checkGate(session().filter((r) => r.kind === 'thorvg-worker')).problems).toContain('no ok thorvg-main desktop run');
    const calm = { ...run('thorvg-worker', 'web', 1, worker.web), conditions: { noise: 'kr1', cpuThrottle: 1 } };
    expect(checkGate([calm]).problems).toContain('gate-thorvg-worker-w2-web-interaction-r1 ran under noise kr1, CPU ×1 (gate needs heavy, ×4)');
  });

  it('runs thorvg-main and thorvg-worker in turn, 2 targets × repeats, interaction, heavy noise, CPU ×4', () => {
    const list = buildRunList({ repeats: 3, only: 'gate' });
    expect(list).toHaveLength(12);
    expect(list.slice(0, 2).map((r) => r.kind)).toEqual(['thorvg-main', 'thorvg-worker']);
    expect(list.every((r) => r.workers === 2 && r.scenario === 'interaction')).toBe(true);
    expect(list[0]!.env).toMatchObject({ BENCH_NOISE: 'heavy', BENCH_CPU_THROTTLE: '4' });
  });
});
