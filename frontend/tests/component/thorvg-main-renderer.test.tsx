import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInPagePort } from '../../src/renderer/lib/reaction-anim/workers/in-page-port';
import type { LottieAnimation, LottieConfig } from '../../src/renderer/lib/reaction-anim/workers/lottie-player';
import { ReactionRendererFactory } from '../../src/renderer/lib/reaction-anim/core/renderer-factory';
import { ThorvgWorkerRenderer } from '../../src/renderer/lib/reaction-anim/engines/thorvg-worker-renderer';
import type { PlayRequest } from '../../src/renderer/lib/reaction-anim/core/renderer';

class FakeAnim implements LottieAnimation {
  isLoaded = true;
  totalFrames = 30;
  duration = 0.5;
  drawn = 0;
  constructor(readonly config: LottieConfig) {}
  setFrame() { this.drawn++; }
  addEventListener() {}
  destroy() {}
}

let transferred = 0;
const proto = HTMLCanvasElement.prototype as unknown as { transferControlToOffscreen?: () => unknown };
// jsdom has no 2D context: the player copies each frame onto the play's canvas through one.
const ctx2d = { clearRect: () => undefined, drawImage: () => undefined };
beforeEach(() => {
  vi.useFakeTimers();
  transferred = 0;
  proto.transferControlToOffscreen = () => { transferred++; return {}; };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => ctx2d) as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete proto.transferControlToOffscreen;
  document.body.innerHTML = '';
});

const req = (over: Partial<PlayRequest> = {}): PlayRequest => {
  const host = document.createElement('div');
  document.body.append(host);
  return { host, reactKey: 'like', file: 'center.json', src: '/r/like/center.json', width: 24, height: 24, loop: false, size: 'small', ...over };
};

describe('thorvg-main', () => {
  it('draws on the main thread: one canvas in host, never transferred, ends with the frames drawn', async () => {
    const anims: FakeAnim[] = [];
    const renderer = new ThorvgWorkerRenderer({
      kind: 'thorvg-main', poolSize: 1, reducedMotion: () => false, dpr: () => 1,
      makeWorker: () => createInPagePort({ create: (c) => { const a = new FakeAnim(c); anims.push(a); return a; }, fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }) }),
    });
    expect(renderer.kind).toBe('thorvg-main');
    const r = req();
    const handle = renderer.play(r)!;
    expect(r.host.querySelectorAll('canvas')).toHaveLength(1);
    expect(transferred).toBe(0);
    await vi.advanceTimersByTimeAsync(700);
    const result = await handle.done;
    expect(result.outcome).toBe('ended');
    expect(result.frames).toBeGreaterThan(0);
    expect(anims[0]!.config.canvas).toBeInstanceOf(HTMLCanvasElement);
    expect(r.host.querySelectorAll('canvas')).toHaveLength(0);
  });

  it('pause/resume on the handle reach the player', async () => {
    const anims: FakeAnim[] = [];
    const renderer = new ThorvgWorkerRenderer({
      kind: 'thorvg-main', poolSize: 1, reducedMotion: () => false, dpr: () => 1,
      makeWorker: () => createInPagePort({ create: (c) => { const a = new FakeAnim(c); anims.push(a); return a; }, fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }) }),
    });
    const handle = renderer.play(req({ loop: true }))!;
    await vi.advanceTimersByTimeAsync(100);
    handle.pause!();
    await vi.advanceTimersByTimeAsync(5);
    const drawn = anims[0]!.drawn;
    await vi.advanceTimersByTimeAsync(500);
    expect(anims[0]!.drawn).toBe(drawn);
    handle.resume!();
    await vi.advanceTimersByTimeAsync(100);
    expect(anims[0]!.drawn).toBeGreaterThan(drawn);
    handle.stop();
  });
});

describe('REACTION_WORKERS', () => {
  it('workers 0 makes thorvg-worker draw on the main thread (thorvg-main)', () => {
    const factory = new ReactionRendererFactory();
    expect(factory.create('thorvg-worker', { workers: 0 }).kind).toBe('thorvg-main');
    expect(factory.create('thorvg-main').kind).toBe('thorvg-main');
  });

  it('workers 5 starts up to five workers, lazily', () => {
    const made = vi.fn(() => ({ postMessage() {}, terminate() {}, onmessage: null, onerror: null, onmessageerror: null }));
    const renderer = new ThorvgWorkerRenderer({ poolSize: 5, reducedMotion: () => false, dpr: () => 1, makeWorker: made });
    for (let i = 0; i < 7; i++) renderer.play(req());
    expect(made).toHaveBeenCalledTimes(5);
  });

  it('warm starts the fixed pool ahead of the first play, once; plays then reuse it', () => {
    const made = vi.fn(() => ({ postMessage() {}, terminate() {}, onmessage: null, onerror: null, onmessageerror: null }));
    const renderer = new ThorvgWorkerRenderer({ poolSize: 2, maxWorkers: 4, reducedMotion: () => false, dpr: () => 1, makeWorker: made });
    renderer.warm();
    renderer.warm();
    expect(made).toHaveBeenCalledTimes(2);
    renderer.play(req());
    renderer.play(req());
    expect(made).toHaveBeenCalledTimes(2);
  });
});
