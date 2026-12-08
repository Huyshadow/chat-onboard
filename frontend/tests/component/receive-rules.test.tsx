import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createScrollGate, createStartPacer, playableAt, restMs } from '../../src/renderer/features/chat/presentation/reactions/receive-rules';

const RULE = { minMs: 300, maxMs: 2_000, busyThreshold: 0.7, budgetThreshold: 0.75 };

describe('scroll gate (9b)', () => {
  it('a step at 800 px/s or faster is fast; a slower reading scroll is not', () => {
    const gate = createScrollGate(800, null);
    expect(gate.lastFastAt()).toBe(-Infinity);
    gate.step(12, 16, 1_000); // 750 px/s: reading
    expect(gate.lastFastAt()).toBe(-Infinity);
    gate.step(13, 16, 1_016); // 812 px/s
    expect(gate.lastFastAt()).toBe(1_016);
    gate.step(5, 16, 1_032);
    expect(gate.lastFastAt()).toBe(1_016);
  });

  it('two steps in one frame are measured over one frame', () => {
    const gate = createScrollGate(800, null);
    gate.step(10, 0, 500); // 10 px over 16 ms = 625 px/s, not Infinity
    expect(gate.lastFastAt()).toBe(-Infinity);
  });
});

describe('when a seen pill may play (9b settle + 9c dwell, in parallel)', () => {
  it('no fast scroll: the dwell from when it was seen', () => {
    expect(playableAt(1_000, -Infinity, 100, 100)).toBe(1_100);
  });

  it('seen during a fast scroll: the dwell counts from the last fast step, together with the settle', () => {
    // Not settle (100) then dwell (100): both end 100 ms after the scroll got slow.
    expect(playableAt(1_000, 1_500, 100, 100)).toBe(1_600);
  });

  it('seen well after the scroll settled: only the dwell', () => {
    expect(playableAt(2_000, 1_500, 100, 100)).toBe(2_100);
  });

  it('a longer settle than dwell holds the play to the settle', () => {
    expect(playableAt(1_000, 1_500, 0, 100)).toBe(1_600);
  });
});

describe('rest after a received play (18)', () => {
  it('calm workers and an empty share: REST_MIN', () => {
    expect(restMs({ busy: 0, budget: 0 }, RULE)).toBe(300);
  });

  it('workers over 70% busy: the most', () => {
    expect(restMs({ busy: 0.71, budget: 0 }, RULE)).toBe(2_000);
    expect(restMs({ busy: 1, budget: 0 }, RULE)).toBe(2_000);
  });

  it('the share at 75% (24 of 32 small) or more: the most', () => {
    expect(restMs({ busy: 0, budget: 24 / 32 }, RULE)).toBe(2_000);
  });

  it('between: a straight line from REST_MIN, led by the busier of the two', () => {
    expect(restMs({ busy: 0.35, budget: 0 }, RULE)).toBe(1_150);
    expect(restMs({ busy: 0.35, budget: 0.6 }, RULE)).toBe(1_660); // 0.6 / 0.75 = 0.8 of the way
  });

  it('REACTION_RECEIVE_COOLDOWN_MS=0: no rest at all, whatever the load', () => {
    expect(restMs({ busy: 1, budget: 1 }, { ...RULE, maxMs: 0 })).toBe(0);
  });

  it('a most below REST_MIN: never above the most', () => {
    expect(restMs({ busy: 0, budget: 0 }, { ...RULE, maxMs: 200 })).toBe(200);
  });

  it('REST_MIN 0: calm means no rest', () => {
    expect(restMs({ busy: 0, budget: 0 }, { ...RULE, minMs: 0 })).toBe(0);
  });
});

describe('start pacer: received plays start one at a time (stagger)', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
  afterEach(() => vi.useRealTimers());

  it('the first start runs at once; the next ones wait their turn, STAGGER ms apart, in the order asked', () => {
    const pacer = createStartPacer(80);
    const started: number[] = [];
    const t0 = Date.now();
    for (const id of [1, 2, 3]) pacer.request(() => { started.push(id); return true; });
    expect(started).toEqual([1]);
    vi.advanceTimersByTime(79);
    expect(started).toEqual([1]);
    vi.advanceTimersByTime(1);
    expect(started).toEqual([1, 2]);
    vi.advanceTimersByTime(80);
    expect(started).toEqual([1, 2, 3]);
    expect(Date.now() - t0).toBe(160);
  });

  it('a pill that gives up its turn does not hold the next one back', () => {
    const pacer = createStartPacer(80);
    const started: number[] = [];
    pacer.request(() => { started.push(1); return true; });
    const cancel = pacer.request(() => { started.push(2); return true; });
    pacer.request(() => { started.push(3); return true; });
    cancel();
    vi.advanceTimersByTime(80);
    expect(started).toEqual([1, 3]);
  });

  it('a turn that started nothing (refused, stale, waiting again) lets the next one start at once', () => {
    const pacer = createStartPacer(80);
    const started: number[] = [];
    pacer.request(() => { started.push(1); return true; });
    pacer.request(() => { started.push(2); return false; });
    pacer.request(() => { started.push(3); return true; });
    vi.advanceTimersByTime(80);
    expect(started).toEqual([1, 2, 3]);
  });

  it('a start long after the last one runs at once', () => {
    const pacer = createStartPacer(80);
    const started: number[] = [];
    pacer.request(() => { started.push(1); return true; });
    vi.advanceTimersByTime(500);
    pacer.request(() => { started.push(2); return true; });
    expect(started).toEqual([1, 2]);
  });

  it('REACTION_START_STAGGER_MS=0: every start runs at once (the old rules)', () => {
    const pacer = createStartPacer(0);
    const started: number[] = [];
    for (const id of [1, 2, 3]) pacer.request(() => { started.push(id); return true; });
    expect(started).toEqual([1, 2, 3]);
  });
});
