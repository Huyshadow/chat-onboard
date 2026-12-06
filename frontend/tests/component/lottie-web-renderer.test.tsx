import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LottieWebRenderer, type LottieWebModule } from '../../src/renderer/features/chat/adapters/reaction-anim/lottie-web-renderer';
import type { PlayRequest } from '../../src/renderer/features/chat/adapters/reaction-anim/renderer';

type Handler = (e?: unknown) => void;
class FakeItem {
  handlers = new Map<string, Handler[]>();
  destroyed = false;
  paused = false;
  constructor(readonly params: { container: HTMLElement; renderer: string; loop: boolean; animationData: unknown }) {}
  addEventListener(name: string, fn: Handler) { this.handlers.set(name, [...(this.handlers.get(name) ?? []), fn]); return () => {}; }
  emit(name: string) { for (const h of this.handlers.get(name) ?? []) h(); }
  destroy() { this.destroyed = true; }
  pause() { this.paused = true; }
  play() { this.paused = false; }
}

let items: FakeItem[];
const fakeModule = (): LottieWebModule => ({
  loadAnimation: (params) => { const it = new FakeItem(params as FakeItem['params']); items.push(it); return it as never; },
});

beforeEach(() => {
  items = [];
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ v: '5.7', fr: 60 }) })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

const req = (over: Partial<PlayRequest> = {}): PlayRequest => {
  const host = document.createElement('div');
  document.body.append(host);
  return { host, reactKey: 'like', file: 'center.json', src: '/r/like/center.json', width: 24, height: 24, loop: false, size: 'small', ...over };
};
const make = (mode: 'svg' | 'canvas', load: () => Promise<LottieWebModule> = async () => fakeModule()) =>
  new LottieWebRenderer({ mode, load, reducedMotion: () => false, dpr: () => 1, log: vi.fn() });
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('LottieWebRenderer', () => {
  it('kind follows the mode', () => {
    expect(make('svg').kind).toBe('lottie-svg');
    expect(make('canvas').kind).toBe('lottie-canvas');
  });

  it('mounts one container per play in host, counts enterFrame, complete → ended and container removed', async () => {
    const renderer = make('svg');
    const r = req();
    const handle = renderer.play(r)!;
    expect(r.host.childElementCount).toBe(1);
    await flush();
    expect(items[0]!.params.renderer).toBe('svg');
    expect(items[0]!.params.container.parentElement).toBe(r.host);
    for (let i = 0; i < 5; i++) items[0]!.emit('enterFrame');
    items[0]!.emit('complete');
    const result = await handle.done;
    expect(result).toMatchObject({ outcome: 'ended', frames: 5 });
    expect(r.host.childElementCount).toBe(0);
    expect(items[0]!.destroyed).toBe(true);
  });

  it('stop() → stopped, container removed', async () => {
    const renderer = make('canvas');
    const r = req({ loop: true });
    const handle = renderer.play(r)!;
    await flush();
    items[0]!.emit('enterFrame');
    handle.stop();
    expect(await handle.done).toMatchObject({ outcome: 'stopped', frames: 1 });
    expect(r.host.childElementCount).toBe(0);
  });

  it('the 41st small play is refused', () => {
    const renderer = make('svg');
    for (let i = 0; i < 40; i++) expect(renderer.play(req({ loop: true }))).not.toBeNull();
    expect(renderer.play(req({ loop: true }))).toBeNull();
    expect(renderer.stats()).toMatchObject({ small: 40, refused: 1 });
  });

  it('a new big group stops the old one; the same group plays together', async () => {
    const renderer = make('svg');
    const a1 = renderer.play(req({ size: 'big', group: 'a', file: 'effect.json' }))!;
    const a2 = renderer.play(req({ size: 'big', group: 'a', file: 'activate.json' }))!;
    expect(renderer.stats().big).toBe(2);
    renderer.play(req({ size: 'big', group: 'b' }));
    expect((await a1.done).outcome).toBe('stopped');
    expect((await a2.done).outcome).toBe('stopped');
    expect(renderer.stats().big).toBe(1);
  });

  it('a rejected load → failed, done resolves, play did not throw', async () => {
    const log = vi.fn();
    const renderer = new LottieWebRenderer({ mode: 'svg', load: () => Promise.reject(new Error('chunk')), reducedMotion: () => false, log });
    const handle = renderer.play(req())!;
    expect((await handle.done).outcome).toBe('failed');
    expect(renderer.stats().failed).toBe(1);
    expect(log).toHaveBeenCalledWith('reaction-anim-failed', expect.objectContaining({ reason: expect.any(String) }));
  });

  it('pause/resume reach the animation', async () => {
    const renderer = make('svg');
    const handle = renderer.play(req({ loop: true }))!;
    await flush();
    handle.pause!();
    expect(items[0]!.paused).toBe(true);
    handle.resume!();
    expect(items[0]!.paused).toBe(false);
  });

  it('reduced motion → null', () => {
    const renderer = new LottieWebRenderer({ mode: 'svg', load: async () => fakeModule(), reducedMotion: () => true });
    expect(renderer.play(req())).toBeNull();
  });
});
