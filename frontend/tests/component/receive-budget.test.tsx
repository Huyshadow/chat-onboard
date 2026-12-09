import { describe, expect, it, vi } from 'vitest';
import { createReceiveBudget, unlimitedReceiveBudget } from '../../src/renderer/lib/reaction-anim/core/receive-budget';

describe('receive budget: the page plays at most a few received reacts at once', () => {
  it('gives out 3 small and 1 big slot, then drops', () => {
    const b = createReceiveBudget({ small: 3, big: 1 });
    const small = [b.take('small'), b.take('small'), b.take('small')];
    expect(small.every((s) => s !== null)).toBe(true);
    expect(b.take('small')).toBeNull();
    const big = b.take('big');
    expect(big).not.toBeNull();
    expect(b.take('big')).toBeNull();
    expect(b.stats()).toMatchObject({ played: 4, dropped: 2, active: { small: 3, big: 1 }, peak: { small: 3, big: 1 } });
  });

  it('a released slot is free again; releasing twice frees it once', () => {
    const b = createReceiveBudget({ small: 1, big: 1 });
    const free = b.take('small')!;
    free();
    free();
    expect(b.stats().active.small).toBe(0);
    expect(b.take('small')).not.toBeNull();
    expect(b.take('small')).toBeNull();
  });

  it('full, a pill with a latest tap gets in line once; each freed slot goes to the first in line, still held', () => {
    const b = createReceiveBudget({ small: 1, big: 1 });
    const free = b.take('small')!;
    const first = { play: vi.fn() };
    const second = { play: vi.fn() };
    expect(b.take('small', first)).toBeNull();
    expect(b.take('small', second)).toBeNull();
    expect(b.take('small', first)).toBeNull(); // asking again keeps its place
    expect(b.stats()).toMatchObject({ dropped: 0, late: 0 });
    b.take('big')!(); // a big slot never goes to a small pill
    expect(first.play).not.toHaveBeenCalled();
    free();
    expect(first.play).toHaveBeenCalledTimes(1);
    expect(second.play).not.toHaveBeenCalled();
    // Handed over, not freed: nobody else gets it, and its release hands it to the next in line.
    expect(b.take('small')).toBeNull();
    first.play.mock.calls[0]![0]();
    expect(second.play).toHaveBeenCalledTimes(1);
    expect(b.stats()).toMatchObject({ late: 2, active: { small: 1 } });
  });

  it('a pill that left the line gets nothing; the slot goes back to the share', () => {
    const b = createReceiveBudget({ small: 1, big: 1 });
    const free = b.take('small')!;
    const gone = { play: vi.fn() };
    b.take('small', gone);
    b.forget(gone);
    free();
    expect(gone.play).not.toHaveBeenCalled();
    expect(b.stats().active.small).toBe(0);
  });

  it('unlimited never drops (REACTION_RECEIVE_LIMIT=0, the old behavior)', () => {
    const b = unlimitedReceiveBudget();
    for (let i = 0; i < 50; i += 1) expect(b.take('big')).not.toBeNull();
    expect(b.stats()).toMatchObject({ played: 50, dropped: 0, peak: { big: 50 } });
  });
});
