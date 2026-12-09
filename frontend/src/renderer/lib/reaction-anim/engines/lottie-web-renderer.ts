import { PlayBook, type PlayContext, type Running } from '../core/play-book';
import type { PlayRequest, RendererOptions } from '../core/renderer';

// lottie-svg / lottie-canvas (renderer benchmark): lottie-web's light builds (no `eval`, which the CSP forbids) on the main
// thread, one SVG tree or one canvas per play. The build is loaded on the first play, so a page using another renderer never
// downloads it.

interface AnimationItem {
  addEventListener(name: 'enterFrame' | 'complete' | 'data_failed' | 'error', fn: () => void): unknown;
  destroy(): void;
  pause(): void;
  play(): void;
}
export interface LottieWebModule {
  loadAnimation(params: {
    container: HTMLElement; renderer: 'svg' | 'canvas'; loop: boolean; autoplay: boolean; animationData: unknown;
    rendererSettings?: { preserveAspectRatio?: string; clearCanvas?: boolean };
  }): AnimationItem;
}

const loadBuild = async (mode: 'svg' | 'canvas'): Promise<LottieWebModule> => {
  const mod = mode === 'svg' ? await import('lottie-web/build/player/lottie_light') : await import('lottie-web/build/player/lottie_light_canvas');
  return mod.default as unknown as LottieWebModule;
};

export class LottieWebRenderer extends PlayBook {
  readonly kind: 'lottie-svg' | 'lottie-canvas';
  private readonly mode: 'svg' | 'canvas';
  private readonly load: () => Promise<LottieWebModule>;
  private module: Promise<LottieWebModule> | null = null;
  private readonly files = new Map<string, Promise<unknown>>();

  constructor(opts: RendererOptions & { mode: 'svg' | 'canvas'; load?: (mode: 'svg' | 'canvas') => Promise<LottieWebModule> }) {
    super(opts);
    this.mode = opts.mode;
    this.kind = opts.mode === 'svg' ? 'lottie-svg' : 'lottie-canvas';
    const load = opts.load ?? loadBuild;
    this.load = () => (this.module ??= load(this.mode).catch((error: unknown) => { this.module = null; throw error; }));
  }

  // One fetch per file; a failed one is dropped so the next play retries.
  private data(src: string): Promise<unknown> {
    let file = this.files.get(src);
    if (!file) {
      file = fetch(src).then((res) => {
        if (!res.ok) throw new Error(`fetch ${res.status}`);
        return res.json() as Promise<unknown>;
      });
      this.files.set(src, file);
      file.catch(() => this.files.delete(src));
    }
    return file;
  }

  protected start(r: PlayRequest, ctx: PlayContext): Running {
    const box = document.createElement('div');
    // The host stacks its surfaces in one grid cell (thread.css), as it does the ThorVG canvas.
    box.style.cssText = `width:${r.width}px;height:${r.height}px;pointer-events:none`;
    r.host.append(box);
    let item: AnimationItem | null = null;
    let stopped = false;
    Promise.all([this.load(), this.data(r.src)]).then(([lottie, animationData]) => {
      if (stopped) return;
      // lottie-web keeps the JSON it is given and mutates it; each play gets its own copy.
      item = lottie.loadAnimation({
        container: box, renderer: this.mode, loop: r.loop, autoplay: true, animationData: structuredClone(animationData),
        rendererSettings: { preserveAspectRatio: 'xMidYMid meet', ...(this.mode === 'canvas' && { clearCanvas: true }) },
      });
      item.addEventListener('enterFrame', () => ctx.frame());
      item.addEventListener('complete', () => ctx.ended());
      item.addEventListener('data_failed', () => ctx.failed('lottie-web data'));
      item.addEventListener('error', () => ctx.failed('lottie-web render'));
    }, (error: unknown) => ctx.failed(error instanceof Error ? error.message : String(error)));
    return {
      stop: () => {
        stopped = true;
        try {
          item?.destroy();
        } finally {
          box.remove();
        }
      },
      pause: () => item?.pause(),
      resume: () => item?.play(),
    };
  }
}
