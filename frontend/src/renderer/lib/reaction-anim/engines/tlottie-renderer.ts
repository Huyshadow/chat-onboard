import { trustedWorkerUrl } from '@renderer/lib/trusted-worker';
// The wasm ships as our own same-origin asset (connect-src 'self'), as dotlottie-web's does.
import wasmUrl from 'tlottie/wasm?url&no-inline';
import { PlayBook, type PlayContext, type Running } from '../core/play-book';
import type { PlayRequest, RendererOptions } from '../core/renderer';

// tlottie (renderer benchmark): the Rust/WASM engine Telegram Web K moved to, through the `tlottie` npm wrapper, in its own
// pool of workers (one WASM instance each, REACTION_WORKERS of them; the wrapper has no main-thread mode, so 0 is 1). It
// draws into a canvas per play on its own clock and reports no frame count: the bench takes its fps from the trace.
//
// The wrapper starts its workers with `new Worker(new URL(...))`, which packaged desktop's Trusted Types refuses. So the
// renderer hands it its own pool whose workers start through `trustedWorkerUrl()` from the same file served as our asset
// (it is one self-contained script). A refusal is reported as `blocked-by-csp`, never patched around.

/** The slice of `tlottie` used here (a test passes a fake). */
export interface TLottieLib {
  TLottie: new (config: {
    canvas: HTMLCanvasElement; src: string; loop: boolean; autoplay: boolean; pool: unknown; wasmUrl: string; forceRender: boolean;
  }) => { on(e: 'complete' | 'error', cb: () => void): void; pause(): void; play(): void; destroy(): void };
  TLottieWorkerPool: new (size?: number) => { getWorker(): Worker; getAllWorkers(): Worker[]; setSize(n: number): void; terminateAll(): void };
  initializeTLottie(opts: { pool: unknown; wasmUrl: string }): Promise<void>;
}

// The wrapper's worker file is not in its package exports; the glob reaches it by a path relative to this file (the web build's
// root is web/, so a root-absolute path would miss it) and Vite serves it as an asset.
const workerFile = Object.values(import.meta.glob('../../../../../../node_modules/tlottie/dist/core/assets/tlottie.worker-*.js', { eager: true, query: '?url&no-inline', import: 'default' }))[0];
const startTLottieWorker = (): Worker => {
  if (!workerFile) throw new Error('tlottie worker file not found');
  return new Worker(trustedWorkerUrl(workerFile), { type: 'module' });
};

class BlockedByCsp extends Error {}

/** A tlottie pool whose workers are made by `make` (the Trusted Types-checked start), round-robin, all made up front. */
function trustedPool(lib: TLottieLib, size: number, make: () => Worker) {
  return new (class extends lib.TLottieWorkerPool {
    private readonly own: Worker[] = [];
    private turn = -1;
    override getAllWorkers(): Worker[] {
      while (this.own.length < size) {
        try {
          this.own.push(make());
        } catch (error) {
          throw new BlockedByCsp(error instanceof Error ? error.message : String(error));
        }
      }
      return [...this.own];
    }
    override getWorker(): Worker {
      const all = this.getAllWorkers();
      this.turn = (this.turn + 1) % all.length;
      return all[this.turn] as Worker;
    }
    override setSize(): void {
      // the size is REACTION_WORKERS, fixed for the page
    }
    override terminateAll(): void {
      for (const w of this.own.splice(0)) w.terminate();
    }
  })(size);
}

export class TLottieRenderer extends PlayBook {
  readonly kind = 'tlottie';
  private readonly lib: () => Promise<TLottieLib>;
  private readonly size: number;
  private readonly makeWorker: () => Worker;
  private ready: Promise<{ lib: TLottieLib; pool: ReturnType<typeof trustedPool> }> | null = null;

  constructor(opts: RendererOptions & { lib?: () => Promise<TLottieLib>; makeWorker?: () => Worker }) {
    super(opts);
    this.lib = opts.lib ?? (() => import('tlottie') as unknown as Promise<TLottieLib>);
    this.makeWorker = opts.makeWorker ?? startTLottieWorker;
    const workers = opts.workers ?? 1;
    if (workers === 0) this.fail('tlottie-workers-0');
    this.size = Math.max(1, workers);
  }

  override dispose(): void {
    super.dispose();
    void this.ready?.then(({ pool }) => pool.terminateAll(), () => {});
  }

  // Loads the wrapper and starts every worker of the pool once; a refused worker makes every play fail the same way.
  private start$(): Promise<{ lib: TLottieLib; pool: ReturnType<typeof trustedPool> }> {
    return (this.ready ??= this.lib().then(async (lib) => {
      const pool = trustedPool(lib, this.size, this.makeWorker);
      pool.getAllWorkers();
      await lib.initializeTLottie({ pool, wasmUrl });
      return { lib, pool };
    }));
  }

  protected start(r: PlayRequest, ctx: PlayContext): Running {
    const canvas = document.createElement('canvas');
    canvas.style.cssText = `width:${r.width}px;height:${r.height}px;pointer-events:none`;
    r.host.append(canvas);
    let player: InstanceType<TLottieLib['TLottie']> | null = null;
    let stopped = false;
    this.start$().then(({ lib, pool }) => {
      if (stopped) return;
      player = new lib.TLottie({ canvas, src: new URL(r.src, location.href).href, loop: r.loop, autoplay: true, pool, wasmUrl, forceRender: true });
      player.on('complete', () => ctx.ended());
      player.on('error', () => ctx.failed('tlottie render'));
    }, (error: unknown) => {
      if (error instanceof BlockedByCsp) ctx.failed('blocked-by-csp');
      else ctx.failed(error instanceof Error ? error.message : String(error));
    });
    return {
      stop: () => {
        stopped = true;
        try {
          player?.destroy();
        } finally {
          canvas.remove();
        }
      },
      pause: () => player?.pause(),
      resume: () => player?.play(),
      extra: () => ({ framesUnmeasured: true }),
    };
  }
}
