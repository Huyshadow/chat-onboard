import type { PlayHandle, PlayRequest, ReactionRenderer, RendererKind, RendererOptions, RendererStats } from './renderer';
import { ThorvgWorkerRenderer } from './thorvg-worker-renderer';

const KINDS: readonly RendererKind[] = ['thorvg-worker', 'css', 'static'];
// Vite fills `import.meta.env`; the renderer's tsconfig does not load vite/client, so declare the one key read here.
// Spelled exactly `import.meta.env` below: Vite only rewrites that form (a cast around `import.meta` hides it).
declare global {
  interface ImportMeta { readonly env?: { readonly VITE_REACTION_RENDERER?: string } }
}
const isKind = (value: string | null | undefined): value is RendererKind => KINDS.includes(value as RendererKind);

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

  static register(kind: RendererKind, make: (opts: RendererOptions) => ReactionRenderer): void {
    this.makers.set(kind, make);
  }

  static create(kind: RendererKind = ReactionRendererFactory.DEFAULT, opts: RendererOptions = {}): ReactionRenderer {
    const make = this.makers.get(kind);
    try {
      if (make) return make(opts);
      this.logOnce(opts, `${kind}: not registered`);
    } catch {
      this.logOnce(opts, `${kind}: maker threw`);
    }
    return new StaticRenderer();
  }

  /** `?reactionRenderer=<kind>` in the page URL, else `VITE_REACTION_RENDERER`, else the default. */
  static fromEnvironment(): RendererKind {
    const fromUrl = new URLSearchParams(globalThis.location?.search ?? '').get('reactionRenderer');
    if (isKind(fromUrl)) return fromUrl;
    const fromBuild = import.meta.env?.VITE_REACTION_RENDERER;
    if (isKind(fromBuild)) return fromBuild;
    return ReactionRendererFactory.DEFAULT;
  }

  private static logOnce(opts: RendererOptions, reason: string) {
    if (this.logged.has(reason)) return;
    this.logged.add(reason);
    (opts.log ?? ((event, f) => console.warn(event, f)))('reaction-renderer-fallback', { reason });
  }
}

ReactionRendererFactory.register('thorvg-worker', (opts) => new ThorvgWorkerRenderer(opts));
ReactionRendererFactory.register('static', () => new StaticRenderer());
