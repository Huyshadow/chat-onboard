import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFrameTicker } from '../../src/renderer/features/chat/adapters/reaction-anim/frame-ticker';
import { JsSpriteRenderer } from '../../src/renderer/features/chat/adapters/reaction-anim/js-sprite-renderer';
import type { PlayRequest } from '../../src/renderer/features/chat/adapters/reaction-anim/renderer';

// A manual rAF: each step() runs the queued callbacks once at `now`.
function fakeRaf() {
  let queue: FrameRequestCallback[] = [];
  let now = 0;
  const raf = vi.fn((cb: FrameRequestCallback) => { queue.push(cb); return queue.length; });
  const step = (ms: number) => { now += ms; const q = queue; queue = []; for (const cb of q) cb(now); };
  return { raf, step, pending: () => queue.length };
}

const manifest = { frames: 120, fps: 60, columns: 11, cell: 224 };
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => manifest })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

const req = (over: Partial<PlayRequest> = {}): PlayRequest => {
  const host = document.createElement('div');
  document.body.append(host);
  return { host, reactKey: 'like', file: 'hover.json', src: '/r/like/hover.json', width: 32, height: 32, loop: true, size: 'small', ...over };
};
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('createFrameTicker', () => {
  it('one rAF loop for many callers; stops when empty', () => {
    const { raf, step, pending } = fakeRaf();
    const ticker = createFrameTicker(raf);
    const a = vi.fn(() => true);
    const b = vi.fn(() => true);
    const offA = ticker.add(a);
    ticker.add(b);
    expect(pending()).toBe(1);
    step(16);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    expect(pending()).toBe(1);
    offA();
    step(16);
    expect(a).toHaveBeenCalledTimes(1);
    b.mockReturnValue(false);
    step(16);
    expect(pending()).toBe(0);
  });
});

describe('JsSpriteRenderer', () => {
  const setup = () => {
    const f = fakeRaf();
    const renderer = new JsSpriteRenderer({
      reducedMotion: () => false, dpr: () => 1, log: vi.fn(),
      ticker: createFrameTicker(f.raf),
      sprite: () => ({ sheet: '/s/like-hover.webp', manifest: '/s/like-hover.json' }),
    });
    return { ...f, renderer };
  };

  it('one div per play with the sheet; after 500 ms a 60 fps clip shows frame 30', async () => {
    const { renderer, step } = setup();
    const r = req();
    renderer.play(r);
    await flush();
    const div = r.host.querySelector('div')!;
    expect(div.style.backgroundImage).toContain('/s/like-hover.webp');
    step(0); // first frame: the clock starts here
    step(500);
    // frame 30 → column 30 % 11 = 8, row 2; cell is scaled to the 32 px play
    expect(div.style.backgroundPosition).toBe(`${-8 * 32}px ${-2 * 32}px`);
  });

  it('loop:false ends after frames/fps with every frame counted once', async () => {
    const { renderer, step } = setup();
    const handle = renderer.play(req({ loop: false }))!;
    await flush();
    step(0);
    for (let i = 0; i < 130; i++) step(1000 / 60);
    const result = await handle.done;
    expect(result.outcome).toBe('ended');
    expect(result.frames).toBeGreaterThanOrEqual(119);
    expect(result.frames).toBeLessThanOrEqual(121);
  });

  it('ten plays share one rAF loop', async () => {
    const { renderer, raf, step } = setup();
    for (let i = 0; i < 10; i++) renderer.play(req());
    await flush();
    raf.mockClear();
    step(16);
    expect(raf).toHaveBeenCalledTimes(1);
  });

  it('pause holds the frame; resume continues from it', async () => {
    const { renderer, step } = setup();
    const r = req();
    const handle = renderer.play(r)!;
    await flush();
    step(0);
    step(100);
    const at = r.host.querySelector('div')!.style.backgroundPosition;
    handle.pause!();
    step(1000);
    expect(r.host.querySelector('div')!.style.backgroundPosition).toBe(at);
    handle.resume!();
    step(17); // the resume tick shows the paused frame again
    step(17);
    expect(r.host.querySelector('div')!.style.backgroundPosition).not.toBe(at);
  });

  it('no sprite for the clip → null, logged once', () => {
    const log = vi.fn();
    const renderer = new JsSpriteRenderer({ reducedMotion: () => false, log, sprite: () => null, ticker: createFrameTicker(fakeRaf().raf) });
    expect(renderer.play(req())).toBeNull();
    expect(renderer.play(req())).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('the paused time is not played: after a long pause the clip continues right after the paused frame', async () => {
    const { renderer, step } = setup();
    const r = req();
    const handle = renderer.play(r)!;
    await flush();
    step(0);
    for (let i = 0; i < 6; i++) step(1000 / 60); // frame 6
    handle.pause!();
    step(1000);
    handle.resume!();
    step(1000 / 60);
    step(1000 / 60);
    // frame 7 or 8 → column 7/8, row 0; a clock that counted the pause would be ~66 frames on (row 6)
    expect(r.host.querySelector('div')!.style.backgroundPosition).toMatch(/^-(224|256)px -0px$|^-(224|256)px 0px$/);
  });
});
