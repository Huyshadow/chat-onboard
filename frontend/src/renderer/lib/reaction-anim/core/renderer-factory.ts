import type { PlayHandle, PlayRequest, ReactionRenderer, RendererKind, RendererOptions, RendererStats } from './renderer';
import { createInPagePort } from '../workers/in-page-port';
import { ThorvgWorkerRenderer } from '../engines/thorvg-worker-renderer';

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

const thorvgMain = (opts: RendererOptions) =>
  new ThorvgWorkerRenderer({ ...opts, kind: 'thorvg-main', poolSize: 1, makeWorker: () => createInPagePort({ recordFrames: opts.harness ?? false }) });

/**
 * Makes reaction renderers by kind. A new renderer is one class plus one `register(kind, …)` call; components only
 * see `ReactionRenderer`. A kind that is not registered, or whose maker throws, gives `StaticRenderer`.
 *
 * The page entry makes one with the startup config (web: /api/config; desktop: the preload) and the harness flag, and
 * hands it to the components (presentation/reactions/renderer-context.tsx, lib/reaction-anim/page-wiring.ts); nothing reads a global.
 */
export class ReactionRendererFactory {
  static readonly DEFAULT: RendererKind = 'thorvg-worker';
  private readonly makers = new Map<RendererKind, (opts: RendererOptions) => ReactionRenderer>();
  private readonly logged = new Set<string>();

  /** `defaults`: options every renderer it makes gets (the harness flag); `create`'s own options win over them. */
  constructor(readonly config: ReactionConfig = DEFAULT_REACTION_CONFIG, private readonly defaults: RendererOptions = {}) {
    // REACTION_WORKERS=0 is the same engine on the main thread (the worker-count sweep's 0 point).
    this.register('thorvg-worker', (opts) => (opts.workers === 0 ? thorvgMain(opts) : new ThorvgWorkerRenderer({ ...opts, poolSize: opts.workers ?? 2 })));
    this.register('thorvg-main', thorvgMain);
    // The benchmark's other renderers register from presentation/reactions/bench-renderers.ts, in REACTION_BENCH=1 builds only.
    this.register('static', () => new StaticRenderer());
  }

  /** REACTION_WORKERS_MAX, never past half the CPU cores (a weak machine would fight its own animations), never under REACTION_WORKERS. */
  maxWorkers(): number {
    const cores = globalThis.navigator?.hardwareConcurrency || 4;
    return Math.max(this.config.workers, Math.min(this.config.maxWorkers, Math.floor(cores / 2)));
  }

  register(kind: RendererKind, make: (opts: RendererOptions) => ReactionRenderer): void {
    this.makers.set(kind, make);
  }

  /** `kind` defaults to REACTION_RENDERER from the startup config (frontend/.env). */
  create(kind: RendererKind = this.config.renderer, opts: RendererOptions = {}): ReactionRenderer {
    const make = this.makers.get(kind);
    const all = { ...this.defaults, ...opts };
    try {
      if (make) return make({ workers: this.config.workers, maxWorkers: this.maxWorkers(), workerClock: this.config.workerClock, ...all });
      this.logOnce(all, `${kind}: not registered`);
    } catch {
      this.logOnce(all, `${kind}: maker threw`);
    }
    return new StaticRenderer();
  }

  private logOnce(opts: RendererOptions, reason: string) {
    if (this.logged.has(reason)) return;
    this.logged.add(reason);
    (opts.log ?? ((event, f) => console.warn(event, f)))('reaction-renderer-fallback', { reason });
  }
}
