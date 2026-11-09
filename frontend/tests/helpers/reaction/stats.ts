// Nearest-rank percentile (p in (0, 100]).
export function percentile(values: number[], p: number): number {
  if (values.length === 0) throw new RangeError('percentile of an empty list');
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] as number;
}

// Frames per half-open [start, start + windowMs) window across [startMs, endMs); a trailing partial window is dropped.
export function fpsWindows(frameTimesMs: number[], startMs: number, endMs: number, windowMs = 1000): number[] {
  const count = Math.floor((endMs - startMs) / windowMs);
  const counts = new Array<number>(count).fill(0);
  for (const t of frameTimesMs) {
    const i = Math.floor((t - startMs) / windowMs);
    if (t >= startMs && i >= 0 && i < count) counts[i] = (counts[i] ?? 0) + 1;
  }
  return counts;
}

export function shareAtLeast(values: number[], min: number): number {
  if (values.length === 0) return 0;
  return values.filter((v) => v >= min).length / values.length;
}

// Max events in any half-open [t, t + windowMs) that starts at an event.
export function maxInRollingWindow(timesMs: number[], windowMs: number): number {
  const sorted = [...timesMs].sort((a, b) => a - b);
  let best = 0;
  let hi = 0;
  for (let lo = 0; lo < sorted.length; lo += 1) {
    if (hi < lo) hi = lo;
    const start = sorted[lo] as number;
    while (hi < sorted.length && (sorted[hi] as number) < start + windowMs) hi += 1;
    best = Math.max(best, hi - lo);
  }
  return best;
}
