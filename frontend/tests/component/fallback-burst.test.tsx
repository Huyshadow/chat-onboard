import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZOOM_BIG_MS, ZOOM_HOVER_MS, ZOOM_TAP_MS, playFallbackBurst } from '../../src/renderer/features/chat/presentation/reactions/components/fallback-burst';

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

describe('the fallback zoom (no clip on the device yet)', () => {
  it('a long press zooms one copy of the still to the big play\'s size (112 px), holds, then shrinks and fades; transform and opacity only', () => {
    const { host, still } = setup();
    const burst = playFallbackBurst({ host, still, size: 20, zoomPx: 112, durationMs: ZOOM_BIG_MS, onEnd: vi.fn() });
    expect(burst).not.toBeNull();
    expect(animations).toHaveLength(1);
    const zoom = animations[0]!;
    expect(zoom.options.duration).toBe(ZOOM_BIG_MS);
    expect(zoom.keyframes.map((k) => k.transform)).toEqual(['scale(1)', 'scale(5.6)', 'scale(5.6)', 'scale(1)']);
    expect(zoom.keyframes.at(-1)!.opacity).toBe(0);
    for (const k of zoom.keyframes) expect(Object.keys(k).filter((p) => !['transform', 'opacity', 'offset', 'easing'].includes(p))).toEqual([]);
    // A copy of the still, not the original, and not marked as a react of its own.
    expect(host.querySelectorAll('img')).toHaveLength(1);
    expect(host.querySelector('[data-react-key]')).toBeNull();
    expect(still.children).toHaveLength(1); // the original is untouched
  });

  it('a tap zooms to its center size, shorter', () => {
    const { host, still } = setup();
    playFallbackBurst({ host, still, size: 20, zoomPx: 38, durationMs: ZOOM_TAP_MS, onEnd: vi.fn() });
    expect(animations[0]!.options.duration).toBe(ZOOM_TAP_MS);
    expect(animations[0]!.keyframes[1]!.transform).toBe('scale(1.9)');
  });

  it('fade: false keeps the copy opaque as it shrinks back', () => {
    const { host, still } = setup();
    playFallbackBurst({ host, still, size: 20, zoomPx: 26, durationMs: ZOOM_HOVER_MS, fade: false, onEnd: vi.fn() });
    expect(animations[0]!.options.duration).toBe(ZOOM_HOVER_MS);
    expect(animations[0]!.keyframes.at(-1)!.opacity).toBe(1);
  });

  it('calls onEnd once when every animation ended, and clears its copies', async () => {
    const { host, still } = setup();
    const onEnd = vi.fn();
    playFallbackBurst({ host, still, size: 20, zoomPx: 112, durationMs: ZOOM_BIG_MS, onEnd });
    await Promise.resolve();
    expect(onEnd).not.toHaveBeenCalled();
    animations.at(-1)!.finish();
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledTimes(1));
    expect(host.children).toHaveLength(0);
  });

  it('cancel stops the animations, removes the copies and never calls onEnd', async () => {
    const { host, still } = setup();
    const onEnd = vi.fn();
    const burst = playFallbackBurst({ host, still, size: 20, zoomPx: 112, durationMs: ZOOM_BIG_MS, onEnd })!;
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
    expect(playFallbackBurst({ host, still, size: 20, zoomPx: 112, durationMs: ZOOM_BIG_MS, onEnd: vi.fn() })).toBeNull();
    expect(animations).toHaveLength(0);
    expect(host.children).toHaveLength(0);
    vi.unstubAllGlobals();
  });

  it('plays nothing where Element.animate does not exist (treated like reduced motion)', () => {
    const { host, still } = setup();
    Element.prototype.animate = undefined as never;
    expect(playFallbackBurst({ host, still, size: 20, zoomPx: 112, durationMs: ZOOM_BIG_MS, onEnd: vi.fn() })).toBeNull();
    expect(host.children).toHaveLength(0);
  });

  it('plays nothing without a still to copy', () => {
    const { host } = setup();
    expect(playFallbackBurst({ host, still: null, size: 20, zoomPx: 112, durationMs: ZOOM_BIG_MS, onEnd: vi.fn() })).toBeNull();
    expect(animations).toHaveLength(0);
  });

  it('an animate that throws leaves nothing behind', () => {
    const { host, still } = setup();
    Element.prototype.animate = (() => { throw new Error('boom'); }) as never;
    expect(playFallbackBurst({ host, still, size: 20, zoomPx: 112, durationMs: ZOOM_BIG_MS, onEnd: vi.fn() })).toBeNull();
    expect(host.children).toHaveLength(0);
  });
});
