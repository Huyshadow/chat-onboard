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

  it('the line is newest tap first: after a burst the most recent tap plays next; a newer tap moves its pill up', () => {
    const b = createReceiveBudget({ small: 1, big: 1 });
    const free = b.take('big')!;
    const [early, middle, late] = [{ play: vi.fn() }, { play: vi.fn() }, { play: vi.fn() }];
    b.take('big', early, 100);
    b.take('big', middle, 200);
    b.take('big', late, 300);
    // The early pill gets a newer tap: it moves to the front.
    b.take('big', early, 400);
    free();
    expect(early.play).toHaveBeenCalledTimes(1);
    early.play.mock.calls[0]![0]();
    expect(late.play).toHaveBeenCalledTimes(1);
    late.play.mock.calls[0]![0]();
    expect(middle.play).toHaveBeenCalledTimes(1);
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

describe('receive budget: the power ladder sets the share', () => {
  it('a lower share refuses new takes; a slot released over it is given back, not handed to the line', () => {
    const b = createReceiveBudget({ small: 3, big: 1 });
    const slots = [b.take('small')!, b.take('small')!, b.take('small')!];
    b.setLimits({ small: 1, big: 1 });
    const waiting = { play: vi.fn() };
    expect(b.take('small', waiting)).toBeNull();
    slots[0]!();
    slots[1]!();
    expect(waiting.play).not.toHaveBeenCalled();
    expect(b.stats().active.small).toBe(1);
    slots[2]!();
    expect(waiting.play).toHaveBeenCalledTimes(1);
  });

  it('a share of 0 drops every tap and empties the line; a larger share later plays the line now', () => {
    const b = createReceiveBudget({ small: 1, big: 1 });
    const held = b.take('small')!;
    const first = { play: vi.fn() };
    expect(b.take('small', first)).toBeNull();
    b.setLimits({ small: 0, big: 0 });
    expect(b.take('small', { play: vi.fn() })).toBeNull();
    expect(b.stats().dropped).toBe(1);
    held();
    expect(first.play).not.toHaveBeenCalled();
    const second = { play: vi.fn() };
    b.setLimits({ small: 0, big: 0 });
    b.setLimits({ small: 2, big: 1 });
    expect(b.take('small', second)).not.toBeNull();
    const third = { play: vi.fn() };
    const fourth = { play: vi.fn() };
    b.take('small');
    b.setLimits({ small: 2, big: 1 });
    expect(b.take('small', third)).toBeNull();
    expect(b.take('small', fourth)).toBeNull();
    b.setLimits({ small: 3, big: 1 });
    expect(third.play).toHaveBeenCalledTimes(1);
    expect(fourth.play).not.toHaveBeenCalled();
  });
});
