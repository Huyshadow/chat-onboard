import type { LottieAnimation, LottieConfig } from '../workers/lottie-player';

// lottie-worker (renderer benchmark): lottie-web's canvas renderer inside our own animation worker, drawing on the
// transferred OffscreenCanvas. lottie-web's own `lottie_worker` build is not used: it starts a blob: worker, which the CSP
// and the Trusted Types policy refuse (as dotlottie-web's DotLottieWorker is not used for the same reason). This is the
// adapter between lottie-web's AnimationItem and the worker's player (lottie-player.ts), which owns the clock.

interface AnimationItem {
  readonly isLoaded: boolean;
  readonly totalFrames: number;
  getDuration(isFrame?: boolean): number;
  goToAndStop(value: number, isFrame: boolean): void;
  addEventListener(name: 'DOMLoaded' | 'data_failed' | 'error', fn: () => void): unknown;
  destroy(): void;
}
/** The slice of lottie-web's light canvas build used here (a test passes a fake). */
export interface LottieWebCanvasLib {
  loadAnimation(params: {
    renderer: 'canvas'; loop: false; autoplay: false; animationData: unknown;
    rendererSettings: { context: unknown; clearCanvas: true; dpr: 1; preserveAspectRatio: 'xMidYMid meet' };
  }): AnimationItem;
}

const EVENTS = { load: 'DOMLoaded', loadError: 'data_failed', renderError: 'error' } as const;

export function lottieWebAnimation(lib: LottieWebCanvasLib, config: LottieConfig): LottieAnimation {
  // No container: lottie-web then draws on the given context and sizes from its canvas, which the player has already
  // set in device pixels, so dpr stays 1. It mutates the JSON it is given, so each play parses its own copy.
  const item = lib.loadAnimation({
    renderer: 'canvas', loop: false, autoplay: false, animationData: JSON.parse(config.data) as unknown,
    rendererSettings: { context: config.canvas.getContext('2d'), clearCanvas: true, dpr: 1, preserveAspectRatio: 'xMidYMid meet' },
  });
  return {
    get isLoaded() { return item.isLoaded; },
    get totalFrames() { return item.totalFrames; },
    get duration() { return item.getDuration(false); },
    setFrame: (frame) => item.goToAndStop(frame, true),
    addEventListener: (type, listener) => item.addEventListener(EVENTS[type], () => listener({ type })),
    destroy: () => item.destroy(),
  };
}

/**
 * lottie-web only loads where `document` exists, and reads `window`, `document.readyState` and a few lookups at load.
 * In a worker this gives it a stand-in: lookups find nothing, a 'canvas' element is an OffscreenCanvas (its matte buffers),
 * any other element is inert. `_isProxy` makes it skip the SVG filters it would build for luma mattes. A scope that already
 * has a document (a page, a test DOM) is left alone.
 */
export function installWorkerDom(scope: Record<string, unknown>, offscreen = (w: number, h: number) => new OffscreenCanvas(w, h)): void {
  if (scope.document) return;
  scope.window ??= scope;
  const inert = () => ({ style: {}, setAttribute() {}, appendChild() {}, removeChild() {} });
  const element = (tag: string) => (tag === 'canvas' ? Object.assign(offscreen(1, 1), { style: {} }) : inert());
  scope.document = {
    _isProxy: true,
    readyState: 'complete',
    body: null,
    createElement: element,
    createElementNS: (_ns: string, tag: string) => element(tag),
    getElementsByTagName: () => [],
    getElementsByClassName: () => [],
    querySelectorAll: () => [],
  };
}
