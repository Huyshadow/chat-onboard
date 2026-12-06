import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FrameCache, frameKey } from '../../../src/renderer/features/chat/adapters/reaction-anim/frame-cache';

const MB = 1024 * 1024;
const bmp = (w: number, h: number) => ({ width: w, height: h, close: vi.fn<() => void>() });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('FrameCache', () => {
  it('frameKey is src|w×h|frame', () => {
    expect(frameKey('/a.json', 64, 64, 3)).toBe('/a.json|64x64|3');
  });

  it('small frames: LRU by bytes within the budget; evicted bitmaps are closed', () => {
    // 1 MB per frame (512 × 512 × 4), budget 3 MB.
    const cache = new FrameCache({ smallBytes: 3 * MB, bigDropMs: 3000 });
    const frames = [0, 1, 2, 3].map(() => bmp(512, 512));
    cache.put('a|0', frames[0]!);
    cache.put('a|1', frames[1]!);
    cache.put('a|2', frames[2]!);
    expect(cache.get('a|0')).toBe(frames[0]); // a|0 is now the most recent
    cache.put('a|3', frames[3]!);
    expect(frames[1]!.close).toHaveBeenCalledTimes(1); // the least recently used
    expect(cache.get('a|1')).toBeUndefined();
    expect(cache.stats()).toMatchObject({ smallBytes: 3 * MB, evictions: 1 });
  });

  it('big frames never count against the small budget nor evict small frames', () => {
    const cache = new FrameCache({ smallBytes: 1 * MB, bigDropMs: 3000 });
    const small = bmp(512, 512);
    cache.put('s|0', small);
    cache.setBigGroup('g');
    for (let i = 0; i < 10; i++) cache.put(`b|${i}`, bmp(512, 512), 'g');
    expect(cache.get('s|0')).toBe(small);
    expect(small.close).not.toHaveBeenCalled();
    expect(cache.stats()).toMatchObject({ smallBytes: 1 * MB, bigBytes: 10 * MB });
  });

  it('a new big group closes the old group\'s frames', () => {
    const cache = new FrameCache({ smallBytes: MB, bigDropMs: 3000 });
    cache.setBigGroup('a');
    const old = bmp(10, 10);
    cache.put('b|0', old, 'a');
    cache.setBigGroup('b');
    expect(old.close).toHaveBeenCalledTimes(1);
    expect(cache.get('b|0')).toBeUndefined();
  });

  it('late frames of a replaced group are closed, not cached', () => {
    const cache = new FrameCache({ smallBytes: MB, bigDropMs: 3000 });
    cache.setBigGroup('a');
    cache.setBigGroup('b');
    const late = bmp(10, 10);
    expect(cache.put('x|0', late, 'a')).toBe(false);
    expect(late.close).toHaveBeenCalledTimes(1);
    expect(cache.get('x|0')).toBeUndefined();
  });

  it('groupEnded drops the group after bigDropMs, not before; a replay of the group cancels the drop', () => {
    const cache = new FrameCache({ smallBytes: MB, bigDropMs: 3000 });
    cache.setBigGroup('g');
    const f = bmp(10, 10);
    cache.put('b|0', f, 'g');
    cache.groupEnded('g');
    vi.advanceTimersByTime(2999);
    expect(cache.get('b|0')).toBe(f);
    cache.setBigGroup('g'); // a quick repeat of the same reaction
    vi.advanceTimersByTime(5000);
    expect(cache.get('b|0')).toBe(f);
    cache.groupEnded('g');
    vi.advanceTimersByTime(3000);
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(cache.stats().bigBytes).toBe(0);
  });

  it('counts hits and misses', () => {
    const cache = new FrameCache({ smallBytes: MB, bigDropMs: 3000 });
    cache.put('a|0', bmp(1, 1));
    cache.get('a|0');
    cache.get('a|1');
    expect(cache.stats()).toMatchObject({ hits: 1, misses: 1 });
  });

  it('replacing a big frame keeps the byte count right (a closed bitmap reports 0 × 0)', () => {
    const real = (w: number, h: number) => { const b = { width: w, height: h, close: vi.fn<() => void>(() => { b.width = 0; b.height = 0; }) }; return b; };
    const cache = new FrameCache({ smallBytes: MB, bigDropMs: 3000 });
    cache.setBigGroup('g');
    cache.put('b|0', real(512, 512), 'g');
    cache.put('b|0', real(512, 512), 'g');
    expect(cache.stats().bigBytes).toBe(MB);
  });
});
