import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLottiePlayer, type LottieAnimation, type LottieConfig } from '../../src/renderer/lib/reaction-anim/workers/lottie-player';
import type { WorkerReply, WorkerRequest } from '../../src/renderer/lib/reaction-anim/core/protocol';

type Listener = (event: { type: string; error?: Error }) => void;

/** Stands in for dotlottie-web's `DotLottie`: loads on the next microtask (or fails), records every setFrame. */
class FakeLottie implements LottieAnimation {
  static made: FakeLottie[] = [];
  static failLoad = false;
  readonly frames: number[] = [];
  readonly listeners = new Map<string, Listener[]>();
  destroyed = false;
  isLoaded = false;
  constructor(readonly config: LottieConfig, readonly totalFrames = 60, readonly duration = 1) {
    FakeLottie.made.push(this);
    void Promise.resolve().then(() => {
      if (FakeLottie.failLoad) return this.emit('loadError', new Error('bad json'));
      this.isLoaded = true;
      this.emit('load');
    });
  }
  setFrame(frame: number) {
    if (this.destroyed) throw new Error('setFrame after destroy');
    this.frames.push(frame);
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  destroy() {
    this.destroyed = true;
  }
  private emit(type: string, error?: Error) {
    for (const l of this.listeners.get(type) ?? []) l({ type, error });
  }
}

/** The worker's requestAnimationFrame, driven by hand: `tick()` runs every waiting callback once, as one BeginFrame does. */
class FakeRaf {
  private next = 1;
  readonly waiting = new Map<number, () => void>();
  request = (cb: () => void): number => {
    const id = this.next++;
    this.waiting.set(id, cb);
    return id;
  };
  cancel = (id: number): void => {
    this.waiting.delete(id);
  };
  /** Runs `n` display frames of `ms` each; Date.now (the player's clock in these tests) advances with them. */
  async ticks(n: number, ms: number) {
    for (let i = 0; i < n; i++) {
      await vi.advanceTimersByTimeAsync(ms);
      const cbs = [...this.waiting.values()];
      this.waiting.clear();
      for (const cb of cbs) cb();
    }
  }
}

const ok = (text: string) => ({ ok: true, status: 200, text: async () => text });

/** A play's canvas: its 2D context records what was copied onto it, and every call in order. */
function playCanvas() {
  const copies: unknown[] = [];
  const ops: ('clear' | 'draw')[] = [];
  const ctx = { clearRect: () => { ops.push('clear'); }, drawImage: (img: unknown) => { ops.push('draw'); copies.push(img); } };
  const canvas = { width: 0, height: 0, getContext: () => ctx } as unknown as OffscreenCanvas;
  return { canvas, copies, ops };
}

function setup(opts: { create?: (c: LottieConfig) => LottieAnimation; maxLoaded?: number; raf?: FakeRaf; readPart?: (sha256: string) => Promise<string> } = {}) {
  // `drawn` (the first frame is on the canvas) goes to its own list, so the rest of the tests read the outcomes alone.
  const replies: WorkerReply[] = [];
  const drawn: number[] = [];
  const fetch = vi.fn(async (_src: string) => ok('{"v":"5.7"}'));
  const player = createLottiePlayer({
    create: opts.create ?? ((config) => new FakeLottie(config)),
    fetch,
    post: (reply) => { if (reply.type === 'drawn') drawn.push(reply.id); else replies.push(reply); },
    now: () => Date.now(),
    offscreen: (width, height) => ({ width, height }) as unknown as OffscreenCanvas,
    ...(opts.maxLoaded !== undefined && { maxLoaded: opts.maxLoaded }),
    ...(opts.raf && { raf: opts.raf.request, cancelRaf: opts.raf.cancel }),
    ...(opts.readPart && { readPart: opts.readPart }),
  });
  const canvases: ReturnType<typeof playCanvas>[] = [];
  const play = (id: number, over: Partial<Extract<WorkerRequest, { type: 'play' }>> = {}) => {
    const c = playCanvas();
    canvases.push(c);
    player.handle({ type: 'play', id, canvas: c.canvas, src: '/a/hover.json', width: 60, height: 60, dpr: 2, loop: false, ...over });
  };
  return { replies, drawn, fetch, player, play, canvases };
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeLottie.made = [];
  FakeLottie.failLoad = false;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('reaction lottie worker', () => {
  it('says drawn once per play, when its first frame is on the canvas and not before the file is loaded', async () => {
    let finishLoad!: () => void;
    const loaded = new Promise<void>((r) => { finishLoad = r; });
    const { drawn, fetch, play } = setup();
    fetch.mockImplementationOnce(async () => { await loaded; return ok('{"v":"5.7"}'); });
    play(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(drawn).toEqual([]);
    finishLoad();
    await vi.advanceTimersByTimeAsync(1100);
    expect(drawn).toEqual([1]);
  });

  it('plays a 1 s file at 60 fps and reports the frames drawn', async () => {
    const { replies, play } = setup();
    play(1, { width: 120, height: 90 });
    await vi.advanceTimersByTimeAsync(1100);

    const anim = FakeLottie.made[0]!;
    expect(anim.config).toMatchObject({ data: '{"v":"5.7"}', autoplay: false, loop: false });
    expect(anim.config.canvas).toMatchObject({ width: 120, height: 90 });
    expect(anim.frames.length).toBeGreaterThanOrEqual(58);
    expect(anim.frames.length).toBeLessThanOrEqual(62);
    expect(anim.frames[0]).toBe(0);
    expect(anim.frames.at(-1)).toBe(59);
    // Frames advance with elapsed time at the file's own rate (60 fps): one file frame per drawn frame.
    expect(anim.frames[30]).toBeCloseTo(30, 0);
    expect(replies).toHaveLength(1);
    const ended = replies[0]!;
    expect(ended).toMatchObject({ type: 'ended', id: 1 });
    if (ended.type !== 'ended') throw new Error('unreachable');
    expect(ended.frames).toBe(anim.frames.length);
    expect(ended.ms).toBeGreaterThanOrEqual(980);
    expect(ended.ms).toBeLessThanOrEqual(1050);
    // The clip stays loaded for the next play of it (the cache drops it, not the play).
    expect(anim.destroyed).toBe(false);
  });

  it('the worker clears its canvas when a play ends, so the clip disappears without waiting for a busy page', async () => {
    const { replies, player, play, canvases } = setup();
    play(1);
    await vi.advanceTimersByTimeAsync(1100);
    expect(replies[0]).toMatchObject({ type: 'ended', id: 1 });
    expect(canvases[0]!.ops.at(-2)).toBe('draw');
    expect(canvases[0]!.ops.at(-1)).toBe('clear');

    play(2, { loop: true });
    await vi.advanceTimersByTimeAsync(300);
    player.handle({ type: 'stop', id: 2 });
    expect(canvases[1]!.ops.at(-1)).toBe('clear');
  });

  it('same src fetched once', async () => {
    const { replies, fetch, play } = setup();
    play(1);
    play(2);
    await vi.advanceTimersByTimeAsync(10);
    play(3);
    await vi.advanceTimersByTimeAsync(1100);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(replies.map((r) => [r.type, r.id]).sort()).toEqual([['ended', 1], ['ended', 2], ['ended', 3]]);
  });

  it('a play that carries the clip\'s JSON (a downloaded react part) loads it as data and never fetches src', async () => {
    const { replies, fetch, play } = setup();
    play(1, { src: 'media://r/abc', data: '{"v":"5.7","own":true}' });
    await vi.advanceTimersByTimeAsync(1100);
    expect(fetch).not.toHaveBeenCalled();
    expect(FakeLottie.made[0]!.config).toMatchObject({ data: '{"v":"5.7","own":true}' });
    expect(replies[0]).toMatchObject({ type: 'ended', id: 1 });
  });

  describe('a downloaded part the worker reads itself (web, readPart)', () => {
    const SHA = 'ab'.repeat(32);
    it('src r/<sha256> with no data is read by readPart once per worker, never fetched', async () => {
      const readPart = vi.fn(async (_sha: string) => '{"v":"5.7","part":true}');
      const { replies, fetch, play } = setup({ readPart });
      play(1, { src: `r/${SHA}` });
      await vi.advanceTimersByTimeAsync(1100);
      play(2, { src: `r/${SHA}` });
      await vi.advanceTimersByTimeAsync(1100);
      expect(readPart.mock.calls).toEqual([[SHA]]);
      expect(fetch).not.toHaveBeenCalled();
      expect(FakeLottie.made[0]!.config).toMatchObject({ data: '{"v":"5.7","part":true}' });
      expect(replies.map((r) => [r.type, r.id])).toEqual([['ended', 1], ['ended', 2]]);
    });

    it('a part not in the cache fails the play and is read again next time', async () => {
      const readPart = vi.fn().mockRejectedValueOnce(new Error('react part not cached')).mockResolvedValue('{"v":"5.7"}');
      const { replies, play } = setup({ readPart });
      play(1, { src: `r/${SHA}` });
      await vi.advanceTimersByTimeAsync(10);
      expect(replies[0]).toMatchObject({ type: 'failed', id: 1 });
      play(2, { src: `r/${SHA}` });
      await vi.advanceTimersByTimeAsync(1100);
      expect(readPart).toHaveBeenCalledTimes(2);
      expect(replies[1]).toMatchObject({ type: 'ended', id: 2 });
    });

    it('data from the page still wins, and any other src is fetched', async () => {
      const readPart = vi.fn(async () => '{"v":"5.7"}');
      const { fetch, play } = setup({ readPart });
      play(1, { src: `r/${SHA}`, data: '{"v":"5.7","own":true}' });
      play(2, { src: '/a/hover.json' });
      play(3, { src: 'r/not-a-sha' });
      await vi.advanceTimersByTimeAsync(1100);
      expect(readPart).not.toHaveBeenCalled();
      expect(fetch.mock.calls.map(([src]) => src)).toEqual(['/a/hover.json', 'r/not-a-sha']);
    });
  });

  it('a failed fetch reports failed and is not cached', async () => {
    const { replies, fetch, play } = setup();
    fetch.mockResolvedValueOnce({ ok: false, status: 404, text: async () => '' });
    play(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(replies).toEqual([{ type: 'failed', id: 1, reason: expect.stringContaining('404') }]);
    play(2);
    await vi.advanceTimersByTimeAsync(1100);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(replies[1]).toMatchObject({ type: 'ended', id: 2 });
  });

  it('DotLottie throws → failed', async () => {
    const { replies, play } = setup({ create: () => { throw new Error('no wasm'); } });
    play(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(replies).toEqual([{ type: 'failed', id: 1, reason: expect.stringContaining('no wasm') }]);
  });

  it('loadError → failed and destroyed', async () => {
    FakeLottie.failLoad = true;
    const { replies, play } = setup();
    play(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(replies).toEqual([{ type: 'failed', id: 1, reason: expect.stringContaining('bad json') }]);
    expect(FakeLottie.made[0]!.destroyed).toBe(true);
  });

  it('setFrame throws mid-play → failed and destroyed', async () => {
    const { replies, play } = setup();
    play(1);
    await vi.advanceTimersByTimeAsync(200);
    const anim = FakeLottie.made[0]!;
    anim.setFrame = () => { throw new Error('render broke'); };
    await vi.advanceTimersByTimeAsync(100);
    expect(replies).toEqual([{ type: 'failed', id: 1, reason: expect.stringContaining('render broke') }]);
    expect(anim.destroyed).toBe(true);
  });

  it('loop restarts until stop, then stop answers ended with the frames drawn', async () => {
    const { replies, player, play } = setup();
    play(7, { loop: true });
    await vi.advanceTimersByTimeAsync(2500);
    const anim = FakeLottie.made[0]!;
    expect(replies).toEqual([]);
    expect(anim.frames.filter((f) => f === 0).length).toBeGreaterThanOrEqual(2);
    player.handle({ type: 'stop', id: 7 });
    // The clip stays loaded for the next play of it (the cache drops it, not the play).
    expect(anim.destroyed).toBe(false);
    const drawn = anim.frames.length;
    expect(drawn).toBeGreaterThanOrEqual(145);
    expect(drawn).toBeLessThanOrEqual(155);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ type: 'ended', id: 7, frames: drawn });
    if (replies[0]!.type !== 'ended') throw new Error('unreachable');
    expect(replies[0]!.ms).toBeGreaterThanOrEqual(2450);
    await vi.advanceTimersByTimeAsync(500);
    expect(anim.frames.length).toBe(drawn);
    expect(replies).toHaveLength(1);
  });

  it('stop before the file loads → ended with 0 frames, nothing drawn later', async () => {
    const { replies, player, play } = setup();
    play(1);
    player.handle({ type: 'stop', id: 1 });
    expect(replies).toEqual([{ type: 'ended', id: 1, frames: 0, ms: 0 }]);
    await vi.advanceTimersByTimeAsync(1100);
    expect(replies).toHaveLength(1);
    for (const anim of FakeLottie.made) {
      expect(anim.frames).toEqual([]);
      expect(anim.destroyed).toBe(false); // loaded and kept: the next play of this clip uses it
    }
  });

  it('stop of an unknown id still answers ended, so the page never waits', () => {
    const { replies, player } = setup();
    player.handle({ type: 'stop', id: 42 });
    expect(replies).toEqual([{ type: 'ended', id: 42, frames: 0, ms: 0 }]);
  });

  it('ignores malformed messages', () => {
    const { replies, player } = setup();
    player.handle({ type: 'nope' });
    player.handle(null);
    expect(replies).toEqual([]);
  });

  it('ended carries what the worker measured for the harness: draw_ms (time inside setFrame) and max_frame_ms (the longest gap between frames)', async () => {
    class SlowLottie extends FakeLottie {
      calls = 0;
      override setFrame(frame: number) {
        super.setFrame(frame);
        this.calls += 1;
        // The 10th frame takes 40 ms to draw (the clock moves while it draws); every other one is free.
        if (this.calls === 10) vi.setSystemTime(Date.now() + 40);
      }
    }
    const { replies, play } = setup({ create: (config) => new SlowLottie(config) });
    play(1);
    await vi.advanceTimersByTimeAsync(1500);
    const ended = replies[0]!;
    if (ended.type !== 'ended') throw new Error('unreachable');
    expect(ended.draw_ms).toBeGreaterThanOrEqual(40);
    expect(ended.draw_ms).toBeLessThan(45);
    // that frame's draw delayed the next tick: the longest gap is about 40 ms past the 16.7 ms frame
    expect(ended.max_frame_ms).toBeGreaterThanOrEqual(40);
    expect(ended.max_frame_ms).toBeLessThan(70);
  });

  it('a play that drew nothing has neither (the zeros of a stop before load stay as they were)', async () => {
    const { replies, player, play } = setup();
    play(1);
    player.handle({ type: 'stop', id: 1 });
    expect(replies).toEqual([{ type: 'ended', id: 1, frames: 0, ms: 0 }]);
  });

  it('pause draws no frame until resume, then the clip continues from where it paused', async () => {
    const { replies, player, play } = setup();
    play(1, { loop: false });
    await vi.advanceTimersByTimeAsync(500);
    const anim = FakeLottie.made[0]!;
    const drawn = anim.frames.length;
    const at = anim.frames.at(-1)!;
    player.handle({ type: 'pause', id: 1 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(anim.frames.length).toBe(drawn);
    expect(replies).toEqual([]);
    player.handle({ type: 'resume', id: 1 });
    await vi.advanceTimersByTimeAsync(20);
    expect(anim.frames.length).toBeGreaterThan(drawn);
    expect(anim.frames[drawn]!).toBeGreaterThanOrEqual(at);
    expect(anim.frames[drawn]!).toBeLessThan(at + 3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(replies.map((r) => r.type)).toEqual(['ended']);
  });

  it('records frame times in ended when asked (main-thread harness)', async () => {
    const replies: WorkerReply[] = [];
    const player = createLottiePlayer({ create: (c) => new FakeLottie(c), fetch: async () => ok('{}'), post: (r) => replies.push(r), now: () => Date.now(), recordFrames: true,
      offscreen: (width, height) => ({ width, height }) as unknown as OffscreenCanvas });
    player.handle({ type: 'play', id: 1, canvas: playCanvas().canvas, src: '/a.json', width: 10, height: 10, dpr: 1, loop: false });
    await vi.advanceTimersByTimeAsync(1100);
    const ended = replies.find((r) => r.type === 'ended') as Extract<WorkerReply, { type: 'ended' }>;
    expect(ended.frame_times).toHaveLength(ended.frames);
  });

  it('each drawn frame is copied from the loaded animation onto the play\'s own canvas', async () => {
    const { play, canvases } = setup();
    play(1, { width: 120, height: 90 });
    await vi.advanceTimersByTimeAsync(1100);
    const anim = FakeLottie.made[0]!;
    expect(canvases[0]!.canvas).toMatchObject({ width: 120, height: 90 });
    expect(canvases[0]!.copies.length).toBe(anim.frames.length);
    expect(canvases[0]!.copies[0]).toBe(anim.config.canvas);
  });

  it('plays of the same clip and size share one loaded animation, at the same time and one after another', async () => {
    const { replies, play } = setup();
    play(1);
    play(2);
    await vi.advanceTimersByTimeAsync(1100);
    play(3);
    await vi.advanceTimersByTimeAsync(1100);
    expect(FakeLottie.made).toHaveLength(1);
    expect(FakeLottie.made[0]!.destroyed).toBe(false);
    expect(replies.map((r) => r.type)).toEqual(['ended', 'ended', 'ended']);
  });

  it('another size or another file loads its own', async () => {
    const { play } = setup();
    play(1);
    play(2, { width: 160, height: 160 });
    play(3, { src: '/a/effect.json' });
    await vi.advanceTimersByTimeAsync(10);
    expect(FakeLottie.made).toHaveLength(3);
  });

  it('keeps at most maxLoaded animations: the least recently used one that no play is drawing is destroyed', async () => {
    const { play } = setup({ maxLoaded: 2 });
    play(1, { src: '/a.json' });
    await vi.advanceTimersByTimeAsync(1100);
    play(2, { src: '/b.json', loop: true });
    await vi.advanceTimersByTimeAsync(10);
    play(3, { src: '/c.json' });
    await vi.advanceTimersByTimeAsync(10);
    const [a, b, c] = FakeLottie.made;
    expect(a!.destroyed).toBe(true);
    expect(b!.destroyed).toBe(false);
    expect(c!.destroyed).toBe(false);
  });

  it('a limit message lowers maxLoaded now: idle clips above it are destroyed, a clip a play is drawing stays', async () => {
    const { play, player } = setup();
    play(1, { src: '/a.json' });
    play(2, { src: '/b.json' });
    await vi.advanceTimersByTimeAsync(1100);
    play(3, { src: '/c.json', loop: true });
    await vi.advanceTimersByTimeAsync(10);
    player.handle({ type: 'limit', maxLoaded: 1 } satisfies WorkerRequest);
    const [a, b, c] = FakeLottie.made;
    expect([a!.destroyed, b!.destroyed, c!.destroyed]).toEqual([true, true, false]);
    // A bad value is ignored.
    player.handle({ type: 'limit', maxLoaded: 0 } satisfies WorkerRequest);
    play(4, { src: '/d.json' });
    await vi.advanceTimersByTimeAsync(10);
    expect(FakeLottie.made[3]!.destroyed).toBe(false);
  });

  it('frames: rasterizes the asked window once per frame into transferred bitmaps, clipped to the clip', async () => {
    const posts: { reply: WorkerReply; transfer?: Transferable[] }[] = [];
    let n = 0;
    const offscreen = (w: number, h: number) => ({ width: w, height: h, transferToImageBitmap: () => ({ n: ++n, width: w, height: h }) }) as unknown as OffscreenCanvas;
    const player = createLottiePlayer({
      create: (c) => new FakeLottie(c, 50, 50 / 60), fetch: async () => ok('{}'), post: (reply, transfer) => posts.push({ reply, transfer }), now: () => Date.now(), offscreen,
    });
    player.handle({ type: 'frames', id: 7, src: '/a/hover.json', width: 64, height: 64, from: 40, count: 30 });
    await vi.advanceTimersByTimeAsync(1);
    const frames = posts.map((p) => p.reply).filter((r): r is Extract<WorkerReply, { type: 'frame' }> => r.type === 'frame');
    expect(frames.map((f) => f.index)).toEqual([40, 41, 42, 43, 44, 45, 46, 47, 48, 49]);
    expect(frames[0]).toMatchObject({ id: 7, total: 50, fps: 60 });
    expect(posts[0]!.transfer).toEqual([frames[0]!.bitmap]);
    expect(FakeLottie.made[0]!.frames).toEqual([40, 41, 42, 43, 44, 45, 46, 47, 48, 49]);
    // a second window of the same clip and size reuses the loaded animation
    player.handle({ type: 'frames', id: 8, src: '/a/hover.json', width: 64, height: 64, from: 0, count: 2 });
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeLottie.made).toHaveLength(1);
  });

  describe('clock raf', () => {
    it('draws on display frames, one file frame per 60 Hz frame, and sets no timer', async () => {
      const raf = new FakeRaf();
      const { replies, play, canvases } = setup({ raf });
      play(1, { clock: 'raf' });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      await raf.ticks(70, 1000 / 60);
      const anim = FakeLottie.made[0]!;
      expect(anim.frames.length).toBeGreaterThanOrEqual(58);
      expect(anim.frames.length).toBeLessThanOrEqual(62);
      expect(anim.frames.at(-1)).toBe(59);
      expect(replies).toEqual([expect.objectContaining({ type: 'ended', id: 1 })]);
      // Complete: no frame request left, and the canvas cleared by the worker itself.
      expect(raf.waiting.size).toBe(0);
      expect(canvases[0]!.ops.at(-1)).toBe('clear');
    });

    it('a 120 Hz display still draws at most 60 frames a second', async () => {
      const raf = new FakeRaf();
      const { play } = setup({ raf });
      play(1, { clock: 'raf', loop: true });
      await vi.advanceTimersByTimeAsync(0);
      await raf.ticks(120, 1000 / 120);
      const drawn = FakeLottie.made[0]!.frames.length;
      expect(drawn).toBeGreaterThanOrEqual(58);
      expect(drawn).toBeLessThanOrEqual(62);
    });

    it('pause cancels the frame request; resume continues', async () => {
      const raf = new FakeRaf();
      const { player, play } = setup({ raf });
      play(1, { clock: 'raf', loop: true });
      await vi.advanceTimersByTimeAsync(0);
      await raf.ticks(10, 1000 / 60);
      player.handle({ type: 'pause', id: 1 });
      expect(raf.waiting.size).toBe(0);
      const before = FakeLottie.made[0]!.frames.length;
      await raf.ticks(10, 1000 / 60);
      expect(FakeLottie.made[0]!.frames.length).toBe(before);
      player.handle({ type: 'resume', id: 1 });
      await raf.ticks(5, 1000 / 60);
      expect(FakeLottie.made[0]!.frames.length).toBeGreaterThan(before);
    });

    it('a player without raf keeps the timer clock', async () => {
      const { replies, play } = setup();
      play(1, { clock: 'raf' });
      await vi.advanceTimersByTimeAsync(1100);
      expect(replies).toEqual([expect.objectContaining({ type: 'ended', id: 1 })]);
    });
  });
});
