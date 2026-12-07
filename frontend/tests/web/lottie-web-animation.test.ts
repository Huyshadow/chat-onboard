import { describe, expect, it, vi } from 'vitest';
import { installWorkerDom, lottieWebAnimation, type LottieWebCanvasLib } from '../../src/renderer/features/chat/adapters/reaction-anim/lottie-web-animation';
import type { LottieConfig } from '../../src/renderer/features/chat/adapters/reaction-anim/lottie-player';

function fakeLib(loadedAtOnce: boolean) {
  const listeners = new Map<string, () => void>();
  const item = {
    isLoaded: loadedAtOnce,
    totalFrames: 90,
    getDuration: vi.fn((isFrame?: boolean) => (isFrame ? 90 : 1.5)),
    goToAndStop: vi.fn(),
    addEventListener: vi.fn((name: string, fn: () => void) => { listeners.set(name, fn); }),
    destroy: vi.fn(),
  };
  const lib: LottieWebCanvasLib = { loadAnimation: vi.fn(() => item) };
  return { lib, item, listeners };
}

const ctx = { canvas: { width: 120, height: 120 } };
const config: LottieConfig = {
  canvas: { width: 120, height: 120, getContext: () => ctx } as unknown as OffscreenCanvas,
  data: '{"v":"5.7.0","layers":[]}', autoplay: false, loop: false,
  renderConfig: { autoResize: false, freezeOnOffscreen: false, devicePixelRatio: 2 },
};

describe('lottieWebAnimation', () => {
  it('loads a fresh copy of the JSON on the canvas context, stopped, at dpr 1 (the canvas is already in device pixels)', () => {
    const { lib } = fakeLib(true);
    lottieWebAnimation(lib, config);
    const params = vi.mocked(lib.loadAnimation).mock.calls[0]![0];
    expect(params).toMatchObject({ renderer: 'canvas', loop: false, autoplay: false, animationData: { v: '5.7.0', layers: [] } });
    expect(params.rendererSettings).toMatchObject({ context: ctx, clearCanvas: true, dpr: 1, preserveAspectRatio: 'xMidYMid meet' });
    expect(params).not.toHaveProperty('container');
  });

  it('maps frames, duration and seeking onto the animation item', () => {
    const { lib, item } = fakeLib(true);
    const anim = lottieWebAnimation(lib, config);
    expect(anim.isLoaded).toBe(true);
    expect(anim.totalFrames).toBe(90);
    expect(anim.duration).toBe(1.5);
    anim.setFrame(12.5);
    expect(item.goToAndStop).toHaveBeenCalledWith(12.5, true);
    anim.destroy();
    expect(item.destroy).toHaveBeenCalled();
  });

  it("turns lottie-web's events into the player's load / loadError / renderError", () => {
    const { lib, listeners } = fakeLib(false);
    const anim = lottieWebAnimation(lib, config);
    const seen: string[] = [];
    anim.addEventListener('load', (e) => seen.push(e.type));
    anim.addEventListener('loadError', (e) => seen.push(e.type));
    anim.addEventListener('renderError', (e) => seen.push(e.type));
    listeners.get('DOMLoaded')!();
    listeners.get('data_failed')!();
    listeners.get('error')!();
    expect(seen).toEqual(['load', 'loadError', 'renderError']);
  });
});

describe('installWorkerDom', () => {
  it('gives a worker global the document/window lottie-web reads at load, without replacing a real one', () => {
    const scope: Record<string, unknown> = {};
    installWorkerDom(scope, (w, h) => ({ width: w, height: h }) as unknown as OffscreenCanvas);
    const doc = scope.document as { readyState: string; createElement(t: string): { width?: number; style: object }; getElementsByTagName(t: string): unknown[] };
    expect(scope.window).toBe(scope);
    expect(doc.readyState).toBe('complete');
    expect(doc.getElementsByTagName('script')).toEqual([]);
    expect(doc.createElement('canvas')).toMatchObject({ width: 1, style: {} });
    expect(doc.createElement('div').style).toEqual({});
    const real = { real: true };
    const page: Record<string, unknown> = { document: real };
    installWorkerDom(page);
    expect(page.document).toBe(real);
  });
});
