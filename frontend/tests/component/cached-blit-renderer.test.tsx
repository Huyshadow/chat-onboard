import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CachedBlitRenderer } from '../../src/renderer/features/chat/adapters/reaction-anim/cached-blit-renderer';
import type { FrameTicker } from '../../src/renderer/features/chat/adapters/reaction-anim/frame-ticker';
import type { WorkerPort } from '../../src/renderer/features/chat/adapters/reaction-anim/in-page-port';
import type { WorkerRequest } from '../../src/renderer/features/chat/adapters/reaction-anim/protocol';
import type { PlayRequest } from '../../src/renderer/features/chat/adapters/reaction-anim/renderer';

type FramesMsg = Extract<WorkerRequest, { type: 'frames' }>;
const bitmap = (w: number, h: number) => { const b = { width: w, height: h, close: vi.fn(() => { b.width = 0; b.height = 0; }) }; return b as unknown as ImageBitmap & { close: ReturnType<typeof vi.fn> }; };

class FakePort implements WorkerPort {
  posted: WorkerRequest[] = [];
  onmessage: ((e: MessageEvent<unknown>) => void) | null = null;
  onerror = null;
  onmessageerror = null;
  postMessage(msg: WorkerRequest) { this.posted.push(msg); }
  terminate() {}
  frames(): FramesMsg[] { return this.posted.filter((m): m is FramesMsg => m.type === 'frames'); }
  /** Answers every frames request so far with `total` frames at 60 fps. */
  answer(total: number, made: ReturnType<typeof bitmap>[] = []) {
    for (const m of this.frames().splice(0)) {
      for (let i = m.from; i < Math.min(total, m.from + m.count); i++) {
        const b = bitmap(m.width, m.height);
        made.push(b);
        this.onmessage?.({ data: { type: 'frame', id: m.id, index: i, total, fps: 60, bitmap: b } } as MessageEvent<unknown>);
      }
    }
    this.posted = this.posted.filter((m) => m.type !== 'frames');
    return made;
  }
}

function manualTicker() {
  const fns = new Set<(now: number) => boolean>();
  let now = 0;
  const ticker: FrameTicker = { add: (fn) => { fns.add(fn); return () => { fns.delete(fn); }; } };
  const step = (ms: number) => { now += ms; for (const fn of [...fns]) if (!fn(now)) fns.delete(fn); };
  return { ticker, step, size: () => fns.size };
}

interface Draw { canvas: HTMLCanvasElement; bitmap: ImageBitmap; x: number; y: number }
let draws: Draw[];
const fakeContext = (canvas: HTMLCanvasElement) => ({
  clearRect: () => {},
  drawImage: (b: ImageBitmap, x: number, y: number) => { draws.push({ canvas, bitmap: b, x, y }); },
  setTransform: () => {},
});

function setup() {
  const port = new FakePort();
  const t = manualTicker();
  const renderer = new CachedBlitRenderer({
    reducedMotion: () => false, dpr: () => 1, log: vi.fn(), workers: 1,
    makeWorker: () => port, ticker: t.ticker, context2d: fakeContext,
  });
  return { port, renderer, ...t };
}

const host = (parent: HTMLElement = document.body) => { const h = document.createElement('span'); parent.append(h); return h; };
const req = (over: Partial<PlayRequest> = {}): PlayRequest => ({ host: host(), reactKey: 'like', file: 'hover.json', src: '/r/like/hover.json', width: 32, height: 32, loop: true, size: 'small', ...over });
const canvases = () => document.querySelectorAll('canvas');

beforeEach(() => { draws = []; });
afterEach(() => { document.body.innerHTML = ''; });

describe('CachedBlitRenderer', () => {
  it('kind is cached-blit-shared', () => {
    expect(setup().renderer.kind).toBe('cached-blit-shared');
  });

  it('two plays in one [data-reaction-row] share ONE canvas; a play outside a row gets its own', () => {
    const { renderer } = setup();
    const row = document.createElement('span');
    row.dataset.reactionRow = '';
    document.body.append(row);
    renderer.play(req({ host: host(row) }));
    renderer.play(req({ host: host(row), reactKey: 'heart', src: '/r/heart/hover.json' }));
    expect(row.querySelectorAll('canvas')).toHaveLength(1);
    renderer.play(req());
    expect(canvases()).toHaveLength(2);
  });

  it('asks the worker for frames once, draws from the cache, ends after the clip', async () => {
    const { renderer, port, step } = setup();
    const handle = renderer.play(req({ loop: false }))!;
    step(0);
    expect(port.frames()).toHaveLength(1);
    port.answer(10);
    for (let i = 0; i < 12; i++) step(1000 / 60);
    const result = await handle.done;
    expect(result.outcome).toBe('ended');
    expect(result.frames).toBeGreaterThanOrEqual(9);
    expect(result.firstPlay).toBe(true);
    expect(draws.length).toBeGreaterThanOrEqual(9);
  });

  it('a second play of the same src at the same size is a repeat: no frames request', async () => {
    const { renderer, port, step } = setup();
    const first = renderer.play(req({ loop: false }))!;
    step(0);
    port.answer(10);
    for (let i = 0; i < 12; i++) step(1000 / 60);
    await first.done;
    const again = renderer.play(req({ loop: false }))!;
    step(0);
    for (let i = 0; i < 12; i++) step(1000 / 60);
    expect(port.frames()).toHaveLength(0);
    const result = await again.done;
    expect(result.firstPlay).toBe(false);
    expect(renderer.cacheStats().hits).toBeGreaterThan(0);
  });

  it('effect + activate of one big group share ONE canvas and draw effect first, then activate', () => {
    const { renderer, port, step } = setup();
    const h = host();
    renderer.play(req({ host: h, size: 'big', group: 'g1', file: 'effect.json', src: '/r/like/effect.json', width: 112, height: 112, loop: false }));
    renderer.play(req({ host: h, size: 'big', group: 'g1', file: 'activate.json', src: '/r/like/activate.json', width: 112, height: 112, loop: false }));
    expect(h.querySelectorAll('canvas')).toHaveLength(1);
    step(0);
    const made = port.answer(30);
    step(1000 / 60);
    const effectIds = new Set(made.slice(0, 30));
    const tickDraws = draws.slice(-2);
    expect(effectIds.has(tickDraws[0]!.bitmap as never)).toBe(true);
    expect(effectIds.has(tickDraws[1]!.bitmap as never)).toBe(false);
  });

  it('host removed mid-play settles stopped and drops the canvas; nothing drawn after', async () => {
    const { renderer, port, step } = setup();
    const r = req();
    const handle = renderer.play(r)!;
    step(0);
    port.answer(10);
    step(1000 / 60);
    r.host.remove();
    step(1000 / 60);
    const n = draws.length;
    expect((await handle.done).outcome).toBe('stopped');
    step(1000 / 60);
    expect(draws.length).toBe(n);
    expect(canvases()).toHaveLength(0);
  });

  it('late frames of a replaced big group are closed, not cached', () => {
    const { renderer, port, step } = setup();
    renderer.play(req({ size: 'big', group: 'a', file: 'effect.json', src: '/r/like/effect.json', width: 112, height: 112, loop: false }));
    step(0);
    renderer.play(req({ size: 'big', group: 'b', file: 'effect.json', src: '/r/heart/effect.json', width: 112, height: 112, loop: false }));
    const lateForA = port.frames().filter((m) => m.src.endsWith('/r/like/effect.json'));
    expect(lateForA).toHaveLength(1);
    const made: ReturnType<typeof bitmap>[] = [];
    port.answer(5, made);
    const aFrames = made.slice(0, 5);
    expect(aFrames.every((b) => b.close.mock.calls.length === 1)).toBe(true);
  });

  it('pause holds the frame, resume continues', () => {
    const { renderer, port, step } = setup();
    const handle = renderer.play(req())!;
    step(0);
    port.answer(60);
    step(100);
    const shown = draws.at(-1)!.bitmap;
    handle.pause!();
    step(500);
    // the held frame is redrawn (the canvas is cleared every tick), never a later one
    expect(draws.at(-1)!.bitmap).toBe(shown);
    handle.resume!();
    step(17);
    step(17);
    expect(draws.at(-1)!.bitmap).not.toBe(shown);
  });

  it('a row opening with a scale animation: the canvas takes the row\'s layout size and plays are placed unscaled', () => {
    const { renderer, port, step } = setup();
    const row = document.createElement('span');
    row.dataset.reactionRow = '';
    document.body.append(row);
    const h = host(row);
    // Mid pop-in at scale 0.5: the rects are half the layout size.
    Object.defineProperty(row, 'offsetWidth', { value: 300 });
    Object.defineProperty(row, 'offsetHeight', { value: 60 });
    row.getBoundingClientRect = () => ({ left: 0, top: 0, width: 150, height: 30, right: 150, bottom: 30, x: 0, y: 0, toJSON: () => ({}) });
    h.getBoundingClientRect = () => ({ left: 50, top: 5, width: 16, height: 16, right: 66, bottom: 21, x: 50, y: 5, toJSON: () => ({}) });
    renderer.play(req({ host: h }));
    const canvas = row.querySelector('canvas')!;
    expect(canvas.style.width).toBe('300px');
    expect(canvas.style.height).toBe('60px');
    step(0);
    port.answer(10);
    step(1000 / 60);
    // host at 100 px in layout (50 / 0.5), 32 px wide (16 / 0.5), so a 32 px play sits at x 100, y 10
    expect(draws.at(-1)).toMatchObject({ x: 100, y: 10 });
  });

  it('a host still hidden when its play starts is placed once it has a layout (not at 0,0 off the canvas)', () => {
    const { renderer, port, step } = setup();
    const row = document.createElement('span');
    row.dataset.reactionRow = '';
    document.body.append(row);
    const h = host(row);
    Object.defineProperty(row, 'offsetWidth', { value: 300 });
    Object.defineProperty(row, 'offsetHeight', { value: 60 });
    row.getBoundingClientRect = () => ({ left: 400, top: 80, width: 300, height: 60, right: 700, bottom: 140, x: 400, y: 80, toJSON: () => ({}) });
    let shown = false; // hidden (display: none) until the component shows it: an all-zero rect
    h.getBoundingClientRect = () => (shown
      ? { left: 440, top: 94, width: 32, height: 32, right: 472, bottom: 126, x: 440, y: 94, toJSON: () => ({}) }
      : { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) });
    renderer.play(req({ host: h }));
    step(0);
    port.answer(10);
    step(1000 / 60);
    expect(draws).toHaveLength(0); // nothing drawn at a made-up place
    shown = true;
    step(1000 / 60);
    expect(draws.at(-1)).toMatchObject({ x: 40, y: 14 });
  });
});
