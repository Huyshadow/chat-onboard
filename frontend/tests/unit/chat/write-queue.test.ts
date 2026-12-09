import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWriteQueue } from '../../../src/chat/application/engine/write-queue';

const schedule = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

describe('DAL write queue', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('commits 50 items without waiting for the timer', async () => {
    const commit = vi.fn(async (_ops: number[]) => {});
    const queue = createWriteQueue({ commit, schedule });
    const input = Array.from({ length: 50 }, (_, i) => i);
    const writes = input.map((op) => queue.push(op));
    await Promise.all(writes);
    expect(commit.mock.calls).toEqual([[input]]);
    expect(queue.size).toBe(0);
  });

  it('commits a partial batch at 5 ms', async () => {
    const commit = vi.fn(async (_ops: number[]) => {});
    const queue = createWriteQueue({ commit, schedule });
    const writes = [queue.push(1), queue.push(2)];
    await vi.advanceTimersByTimeAsync(4);
    expect(commit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all(writes);
    expect(commit.mock.calls).toEqual([[[1, 2]]]);
  });

  it('keeps a second flush behind the first transaction', async () => {
    let finish!: () => void;
    const first = new Promise<void>((resolve) => { finish = resolve; });
    const commit = vi.fn(async (ops: number[]) => { if (ops[0] === 1) await first; });
    const queue = createWriteQueue({ commit, schedule });
    const firstWrite = queue.push(1);
    const flushing = queue.flush();
    const nextWrite = queue.push(2);
    const nextFlush = queue.flush();
    await vi.advanceTimersByTimeAsync(5);
    expect(commit.mock.calls).toEqual([[[1]]]);
    finish();
    await Promise.all([firstWrite, nextWrite, flushing, nextFlush]);
    expect(commit.mock.calls).toEqual([[[1]], [[2]]]);
  });

  it('retains failed writes at the head and retries them on the next flush', async () => {
    const commit = vi.fn(async (_ops: string[]) => {});
    commit.mockRejectedValueOnce(new Error('disk temporarily unavailable'));
    const queue = createWriteQueue({ commit, schedule });
    const first = queue.push('a');
    const second = queue.push('b');
    const checked = Promise.all([
      expect(first).rejects.toThrow('disk temporarily unavailable'),
      expect(second).rejects.toThrow('disk temporarily unavailable'),
      expect(queue.flush()).rejects.toThrow('disk temporarily unavailable'),
    ]);
    await checked;
    expect(queue.size).toBe(2);
    await vi.advanceTimersByTimeAsync(50);
    expect(commit).toHaveBeenCalledTimes(1);
    const third = queue.push('c');
    await queue.flush();
    await third;
    expect(commit.mock.calls).toEqual([[['a', 'b']], [['a', 'b', 'c']]]);
    expect(queue.size).toBe(0);
  });

  it('stats(): how many writes wait (the one in flight included) and how old the oldest is, for the harness', async () => {
    let t = 1_000;
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const queue = createWriteQueue({ commit: async () => { await held; }, schedule, now: () => t });
    expect(queue.stats()).toEqual({ depth: 0, oldest_ms: 0 });
    const a = queue.push(1);
    t = 1_040;
    const b = queue.push(2);
    t = 1_100;
    expect(queue.stats()).toEqual({ depth: 2, oldest_ms: 100 });
    await vi.advanceTimersByTimeAsync(5); // the commit starts and stays in flight: its writes still count
    expect(queue.stats()).toEqual({ depth: 2, oldest_ms: 100 });
    finish();
    await Promise.all([a, b]);
    expect(queue.stats()).toEqual({ depth: 0, oldest_ms: 0 });
  });
});
