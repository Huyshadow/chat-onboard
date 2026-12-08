import { afterEach, describe, expect, it, vi } from 'vitest';
import { TLottieRenderer, type TLottieLib } from '../../src/renderer/features/chat/adapters/reaction-anim/tlottie-renderer';
import type { PlayRequest } from '../../src/renderer/features/chat/adapters/reaction-anim/renderer';

type Listener = (p: unknown) => void;
class FakePlayer {
  static made: FakePlayer[] = [];
  listeners = new Map<string, Listener[]>();
  destroyed = false;
  paused = false;
  constructor(readonly config: { canvas: HTMLCanvasElement; src?: string; loop?: boolean; pool?: unknown; forceRender?: boolean; wasmUrl?: string }) { FakePlayer.made.push(this); }
  on(e: string, cb: Listener) { this.listeners.set(e, [...(this.listeners.get(e) ?? []), cb]); }
  off() {}
  emit(e: string) { for (const l of this.listeners.get(e) ?? []) l({}); }
  pause() { this.paused = true; }
  play() { this.paused = false; }
  destroy() { this.destroyed = true; }
}

function fakeLib(opts: { getWorker?: () => Worker } = {}) {
  const sizes: number[] = [];
  class FakePool {
    constructor(size = 1) { sizes.push(size); }
    getWorker(): Worker { return opts.getWorker ? opts.getWorker() : ({} as Worker); }
    getAllWorkers(): Worker[] { return []; }
    setSize() {}
    terminateAll() {}
  }
  const lib = { TLottie: FakePlayer, TLottieWorkerPool: FakePool, initializeTLottie: vi.fn(async () => {}) } as unknown as TLottieLib;
  return { lib, sizes };
}

const req = (over: Partial<PlayRequest> = {}): PlayRequest => {
  const host = document.createElement('div');
  document.body.append(host);
  return { host, reactKey: 'like', file: 'center.json', src: '/r/like/center.json', width: 24, height: 24, loop: false, size: 'small', ...over };
};
const flush = () => new Promise((r) => setTimeout(r, 0));
afterEach(() => { FakePlayer.made = []; document.body.innerHTML = ''; });

describe('TLottieRenderer', () => {
  it('one canvas per play, forceRender, its own pool; complete → ended with frames unmeasured', async () => {
    const { lib } = fakeLib();
    const renderer = new TLottieRenderer({ lib: async () => lib, workers: 2, reducedMotion: () => false, dpr: () => 1, makeWorker: () => ({} as Worker) });
    expect(renderer.kind).toBe('tlottie');
    const r = req();
    const handle = renderer.play(r)!;
    expect(r.host.querySelectorAll('canvas')).toHaveLength(1);
    await flush();
    const p = FakePlayer.made[0]!;
    expect(p.config).toMatchObject({ forceRender: true, loop: false });
    expect(p.config.pool).toBeDefined();
    p.emit('complete');
    expect(await handle.done).toMatchObject({ outcome: 'ended', frames: 0, framesUnmeasured: true });
    expect(p.destroyed).toBe(true);
    expect(r.host.querySelectorAll('canvas')).toHaveLength(0);
  });

  it('caps and big groups as every kind', async () => {
    const { lib } = fakeLib();
    const renderer = new TLottieRenderer({ lib: async () => lib, reducedMotion: () => false, makeWorker: () => ({} as Worker) });
    for (let i = 0; i < 40; i++) renderer.play(req({ loop: true }));
    expect(renderer.play(req())).toBeNull();
    const a = renderer.play(req({ size: 'big', group: 'a' }))!;
    renderer.play(req({ size: 'big', group: 'b' }));
    expect((await a.done).outcome).toBe('stopped');
  });

  it('workers 0 becomes a pool of 1, logged once', async () => {
    const { lib, sizes } = fakeLib();
    const log = vi.fn();
    const renderer = new TLottieRenderer({ lib: async () => lib, workers: 0, reducedMotion: () => false, log, makeWorker: () => ({} as Worker) });
    renderer.play(req());
    renderer.play(req());
    await flush();
    expect(sizes).toEqual([1]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('reaction-anim-failed', { reason: 'tlottie-workers-0' });
  });

  it('a worker refused by Trusted Types → the play fails (still shown), logged blocked-by-csp, nothing thrown', async () => {
    const { lib } = fakeLib();
    const log = vi.fn();
    const renderer = new TLottieRenderer({
      lib: async () => lib, reducedMotion: () => false, log,
      makeWorker: () => { throw new TypeError('worker URL not allowed'); },
    });
    const handle = renderer.play(req())!;
    expect((await handle.done).outcome).toBe('failed');
    expect(renderer.stats().failed).toBe(1);
    expect(log).toHaveBeenCalledWith('reaction-anim-failed', { reason: 'blocked-by-csp' });
  });

  it('pause/resume reach the player', async () => {
    const { lib } = fakeLib();
    const renderer = new TLottieRenderer({ lib: async () => lib, reducedMotion: () => false, makeWorker: () => ({} as Worker) });
    const handle = renderer.play(req({ loop: true }))!;
    await flush();
    handle.pause!();
    expect(FakePlayer.made[0]!.paused).toBe(true);
    handle.resume!();
    expect(FakePlayer.made[0]!.paused).toBe(false);
  });
});
