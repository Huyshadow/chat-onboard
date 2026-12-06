import type { PlayHandle, PlayRequest, ReactionRenderer, RendererKind, RendererOptions, RendererStats } from './renderer';
import { CachedBlitRenderer } from './cached-blit-renderer';
import { createInPagePort } from './in-page-port';
import { LottieWebRenderer } from './lottie-web-renderer';
import { ThorvgWorkerRenderer } from './thorvg-worker-renderer';
import { TLottieRenderer } from './tlottie-renderer';

import { DEFAULT_REACTION_CONFIG, type ReactionConfig } from '@shared/reaction-config';

/** Never animates: every caller keeps its static image. The fallback when no other renderer can be made. */
export class StaticRenderer implements ReactionRenderer {
  readonly kind = 'static';
  play(_r: PlayRequest): PlayHandle | null {
    return null;
  }
  stats(): RendererStats {
    return { small: 0, big: 0, refused: 0, failed: 0 };
  }
  dispose(): void {}
}

/**
 * Makes reaction renderers by kind. A new renderer is one class plus one `register(kind, …)` call; components only
 * see `ReactionRenderer`. A kind that is not registered, or whose maker throws, gives `StaticRenderer`.
 */
export class ReactionRendererFactory {
  static readonly DEFAULT: RendererKind = 'thorvg-worker';
  private static readonly makers = new Map<RendererKind, (opts: RendererOptions) => ReactionRenderer>();
  private static readonly logged = new Set<string>();
  private static current: ReactionConfig = DEFAULT_REACTION_CONFIG;

  /** The page entry calls this once, before the first render, with the startup config (web: /api/config; desktop: the preload). */
  static configure(config: ReactionConfig): void {
    this.current = config;
  }

  static config(): ReactionConfig {
    return this.current;
  }

  static register(kind: RendererKind, make: (opts: RendererOptions) => ReactionRenderer): void {
    this.makers.set(kind, make);
  }

  static create(kind: RendererKind = ReactionRendererFactory.DEFAULT, opts: RendererOptions = {}): ReactionRenderer {
    const make = this.makers.get(kind);
    try {
      if (make) return make({ workers: this.current.workers, ...opts });
      this.logOnce(opts, `${kind}: not registered`);
    } catch {
      this.logOnce(opts, `${kind}: maker threw`);
    }
    return new StaticRenderer();
  }

  /** REACTION_RENDERER from the startup config (frontend/.env), else the default. */
  static fromEnvironment(): RendererKind {
    return this.current.renderer;
  }

  private static logOnce(opts: RendererOptions, reason: string) {
    if (this.logged.has(reason)) return;
    this.logged.add(reason);
    (opts.log ?? ((event, f) => console.warn(event, f)))('reaction-renderer-fallback', { reason });
  }
}

const thorvgMain = (opts: RendererOptions) => new ThorvgWorkerRenderer({ ...opts, kind: 'thorvg-main', poolSize: 1, makeWorker: createInPagePort });
// REACTION_WORKERS=0 is the same engine on the main thread (the worker-count sweep's 0 point).
ReactionRendererFactory.register('thorvg-worker', (opts) => (opts.workers === 0 ? thorvgMain(opts) : new ThorvgWorkerRenderer({ ...opts, poolSize: opts.workers ?? 2 })));
ReactionRendererFactory.register('thorvg-main', thorvgMain);
ReactionRendererFactory.register('cached-blit-shared', (opts) => new CachedBlitRenderer(opts));
ReactionRendererFactory.register('tlottie', (opts) => new TLottieRenderer(opts));
ReactionRendererFactory.register('lottie-svg', (opts) => new LottieWebRenderer({ ...opts, mode: 'svg' }));
ReactionRendererFactory.register('lottie-canvas', (opts) => new LottieWebRenderer({ ...opts, mode: 'canvas' }));
ReactionRendererFactory.register('static', () => new StaticRenderer());
