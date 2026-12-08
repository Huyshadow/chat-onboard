import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withInteractStop } from '../../src/renderer/features/chat/adapters/reaction-anim/interact-stop-renderer';
import type { PlayHandle, PlayRequest, PlayResult, ReactionRenderer } from '../../src/renderer/features/chat/adapters/reaction-anim/renderer';

class FakeIO {
  static last: FakeIO;
  observed = new Set<Element>();
  constructor(readonly cb: (entries: { target: Element; isIntersecting: boolean }[]) => void) { FakeIO.last = this; }
  observe(el: Element) { this.observed.add(el); }
  unobserve(el: Element) { this.observed.delete(el); }
  disconnect() { this.observed.clear(); }
  leave(el: Element) { this.cb([{ target: el, isIntersecting: false }]); }
}

interface FakePlay { handle: PlayHandle; stopped: boolean; paused: boolean; resolve(r: PlayResult): void }
function fakeInner(withPause = true) {
  const plays: FakePlay[] = [];
  const inner: ReactionRenderer = {
    kind: 'thorvg-worker',
    play: () => {
      let resolve!: (r: PlayResult) => void;
      const done = new Promise<PlayResult>((res) => { resolve = res; });
      const p: FakePlay = { stopped: false, paused: false, resolve, handle: null as unknown as PlayHandle };
      p.handle = {
        done,
        stop: () => { p.stopped = true; resolve({ outcome: 'stopped', frames: 0, ms: 0 }); },
        ...(withPause && { pause: () => { p.paused = true; }, resume: () => { p.paused = false; } }),
      };
      plays.push(p);
      return p.handle;
    },
    stats: () => ({ small: 0, big: 0, refused: 0, failed: 0 }),
    dispose: () => {},
  };
  return { inner, plays };
}

const req = (over: Partial<PlayRequest> = {}): PlayRequest => {
  const host = document.createElement('div');
  document.body.append(host);
  return { host, reactKey: 'like', file: 'hover.json', src: '/x.json', width: 32, height: 32, loop: true, size: 'small', ...over };
};
const deps = () => ({ io: FakeIO as unknown as typeof IntersectionObserver, root: document, idleMs: 150 });

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); document.body.innerHTML = ''; });

describe('withInteractStop', () => {
  it('off → the renderer itself', () => {
    const { inner } = fakeInner();
    expect(withInteractStop(inner, false, deps())).toBe(inner);
  });

  it('a host leaving the screen stops its play', async () => {
    const { inner, plays } = fakeInner();
    const r = req();
    const handle = withInteractStop(inner, true, deps()).play(r)!;
    FakeIO.last.leave(r.host);
    expect(plays[0]!.stopped).toBe(true);
    expect((await handle.done).outcome).toBe('stopped');
  });

  it('a scroll pauses the running plays; 150 ms of no scroll resumes them', () => {
    const { inner, plays } = fakeInner();
    const policy = withInteractStop(inner, true, deps());
    policy.play(req());
    policy.play(req({ size: 'big', loop: false }));
    document.dispatchEvent(new Event('scroll'));
    expect(plays.every((p) => p.paused)).toBe(true);
    vi.advanceTimersByTime(100);
    document.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(100);
    expect(plays.every((p) => p.paused)).toBe(true);
    vi.advanceTimersByTime(60);
    expect(plays.every((p) => !p.paused)).toBe(true);
  });

  it('a handle without pause is stopped by a scroll instead', () => {
    const { inner, plays } = fakeInner(false);
    withInteractStop(inner, true, deps()).play(req());
    document.dispatchEvent(new Event('scroll'));
    expect(plays[0]!.stopped).toBe(true);
  });

  it('pointerdown on a playing host stops that play only', () => {
    const { inner, plays } = fakeInner();
    const policy = withInteractStop(inner, true, deps());
    const a = req();
    policy.play(a);
    policy.play(req());
    a.host.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(plays.map((p) => p.stopped)).toEqual([true, false]);
  });

  it('emits interact.stop / interact.pause with the time for abort latency', () => {
    const { inner } = fakeInner();
    const emit = vi.fn();
    const policy = withInteractStop(inner, true, { ...deps(), observe: { emit } });
    const r = req();
    policy.play(r);
    document.dispatchEvent(new Event('scroll'));
    r.host.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(emit).toHaveBeenCalledWith('interact.pause', expect.objectContaining({ at: expect.any(Number) }));
    expect(emit).toHaveBeenCalledWith('interact.stop', expect.objectContaining({ reason: 'tap', at: expect.any(Number) }));
  });

  it('a tap on the element around a playing host stops it (the host itself has pointer-events: none)', () => {
    const { inner, plays } = fakeInner();
    const policy = withInteractStop(inner, true, deps());
    const button = document.createElement('button');
    document.body.append(button);
    const host = document.createElement('span');
    host.style.pointerEvents = 'none';
    button.append(host);
    policy.play(req({ host }));
    policy.play(req());
    button.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(plays.map((p) => p.stopped)).toEqual([true, false]);
  });
});
