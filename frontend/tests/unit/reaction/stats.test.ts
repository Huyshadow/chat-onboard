import { describe, expect, it } from 'vitest';
import { fpsWindows, maxInRollingWindow, percentile, shareAtLeast } from '../../helpers/reaction/stats';

describe('percentile', () => {
  it('uses nearest-rank', () => {
    const v = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(v, 95)).toBe(95);
    expect(percentile([5], 99)).toBe(5);
  });
  it('throws RangeError on empty input', () => {
    expect(() => percentile([], 50)).toThrow(RangeError);
  });
});

describe('fpsWindows', () => {
  it('counts frames per half-open 1 s window', () => {
    const times = Array.from({ length: 120 }, (_, i) => (i * 1000) / 60);
    expect(fpsWindows(times, 0, 2000)).toEqual([60, 60]);
  });
});

describe('shareAtLeast', () => {
  it('returns the share of values at or above min', () => {
    expect(shareAtLeast([60, 49, 55, 50], 50)).toBe(0.75);
  });
});

describe('maxInRollingWindow', () => {
  it('finds the densest half-open window starting at an event', () => {
    expect(maxInRollingWindow([0, 100, 200, 600, 1100], 1000)).toBe(4);
    expect(maxInRollingWindow([0, 500, 1000, 1500], 1000)).toBe(2);
  });
});
