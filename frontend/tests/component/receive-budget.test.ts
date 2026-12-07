import { describe, expect, it } from 'vitest';
import { createReceiveBudget, unlimitedReceiveBudget } from '../../src/renderer/features/chat/presentation/reactions/receive-budget';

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

  it('unlimited never drops (REACTION_RECEIVE_LIMIT=0, the old behavior)', () => {
    const b = unlimitedReceiveBudget();
    for (let i = 0; i < 50; i += 1) expect(b.take('big')).not.toBeNull();
    expect(b.stats()).toMatchObject({ played: 50, dropped: 0, peak: { big: 50 } });
  });
});
