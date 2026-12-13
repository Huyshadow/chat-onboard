import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BURST_FLY_MS, BURST_PARTICLES, BURST_POP_MS, playFallbackBurst } from '../../src/renderer/features/chat/presentation/reactions/components/fallback-burst';

interface FakeAnimation { target: Element; keyframes: Keyframe[]; options: KeyframeAnimationOptions; cancel: ReturnType<typeof vi.fn>; finish(): void }

const original = Element.prototype.animate;
const animations: FakeAnimation[] = [];

/** `Element.animate` as a recorder: the test finishes each animation, or cancels it (which rejects `finished`, as a browser does). */
function stubAnimate() {
  Element.prototype.animate = function (this: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
    let resolve!: () => void;
    let reject!: (e: unknown) => void;
    const finished = new Promise<Animation>((res, rej) => { resolve = () => res(undefined as never); reject = rej; });
    finished.catch(() => undefined);
    const fake: FakeAnimation = {
      target: this, keyframes, options,
      cancel: vi.fn(() => reject(new DOMException('cancelled', 'AbortError'))),
      finish: resolve,
    };
    animations.push(fake);
    return { finished, cancel: fake.cancel } as unknown as Animation;
  } as typeof original;
}

const setup = () => {
  const host = document.createElement('span');
  const still = document.createElement('span');
  still.dataset.reactKey = 'heart';
  still.innerHTML = '<img src="/heart.webp" width="20" height="20">';
  document.body.append(host);
  return { host, still };
};

beforeEach(() => { animations.length = 0; stubAnimate(); });
afterEach(() => {
  Element.prototype.animate = original;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('the code-drawn burst', () => {
  it('pops the still (scale 1 → 1.5 → 1, ~400 ms) and flies 6 copies outward and out (~600 ms), transform and opacity only', () => {
    const { host, still } = setup();
    const burst = playFallbackBurst({ host, still, size: 20, radius: 40, onEnd: vi.fn() });
    expect(burst).not.toBeNull();
    expect(host.children).toHaveLength(1 + BURST_PARTICLES);
    const [pop, ...flies] = animations;
    expect(pop!.options.duration).toBe(BURST_POP_MS);
    expect(pop!.keyframes.map((k) => k.transform)).toEqual(['scale(1)', 'scale(1.5)', 'scale(1)']);
    expect(flies).toHaveLength(BURST_PARTICLES);
    for (const fly of flies) {
      expect(fly.options.duration).toBe(BURST_FLY_MS);
      expect(fly.keyframes.at(-1)).toMatchObject({ opacity: 0 });
      for (const k of fly.keyframes) expect(Object.keys(k).every((p) => ['transform', 'opacity', 'offset'].includes(p))).toBe(true);
    }
    // They fly in different directions, about `radius` away.
    const ends = new Set(flies.map((f) => String(f.keyframes.at(-1)!.transform)));
    expect(ends.size).toBe(BURST_PARTICLES);
    // Copies of the still, not the original, and not marked as a react of their own.
    expect(host.querySelectorAll('img')).toHaveLength(1 + BURST_PARTICLES);
    expect(host.querySelector('[data-react-key]')).toBeNull();
    expect(still.children).toHaveLength(1); // the original is untouched
  });

  it('calls onEnd once when every animation ended, and clears its copies', async () => {
    const { host, still } = setup();
    const onEnd = vi.fn();
    playFallbackBurst({ host, still, size: 20, radius: 40, onEnd });
    for (const a of animations.slice(0, -1)) a.finish();
    await Promise.resolve();
    await Promise.resolve();
    expect(onEnd).not.toHaveBeenCalled();
    animations.at(-1)!.finish();
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledTimes(1));
    expect(host.children).toHaveLength(0);
  });

  it('cancel stops the animations, removes the copies and never calls onEnd', async () => {
    const { host, still } = setup();
    const onEnd = vi.fn();
    const burst = playFallbackBurst({ host, still, size: 20, radius: 40, onEnd })!;
    burst.cancel();
    expect(animations.every((a) => a.cancel.mock.calls.length >= 1)).toBe(true);
    expect(host.children).toHaveLength(0);
    for (const a of animations) a.finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(onEnd).not.toHaveBeenCalled();
    expect(() => burst.cancel()).not.toThrow();
  });

  it('plays nothing under prefers-reduced-motion: reduce', () => {
    const { host, still } = setup();
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduce') }));
    expect(playFallbackBurst({ host, still, size: 20, radius: 40, onEnd: vi.fn() })).toBeNull();
    expect(animations).toHaveLength(0);
    expect(host.children).toHaveLength(0);
    vi.unstubAllGlobals();
  });

  it('plays nothing where Element.animate does not exist (treated like reduced motion)', () => {
    const { host, still } = setup();
    Element.prototype.animate = undefined as never;
    expect(playFallbackBurst({ host, still, size: 20, radius: 40, onEnd: vi.fn() })).toBeNull();
    expect(host.children).toHaveLength(0);
  });

  it('plays nothing without a still to copy', () => {
    const { host } = setup();
    expect(playFallbackBurst({ host, still: null, size: 20, radius: 40, onEnd: vi.fn() })).toBeNull();
    expect(animations).toHaveLength(0);
  });

  it('an animate that throws leaves nothing behind', () => {
    const { host, still } = setup();
    Element.prototype.animate = (() => { throw new Error('boom'); }) as never;
    expect(playFallbackBurst({ host, still, size: 20, radius: 40, onEnd: vi.fn() })).toBeNull();
    expect(host.children).toHaveLength(0);
  });
});
