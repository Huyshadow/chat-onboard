import { pageTicker, type FrameTicker } from '../frames/frame-ticker';
import { PlayBook, type PlayContext, type Running } from '../core/play-book';
import type { PlayRequest, ReactionClipFile, RendererOptions } from '../core/renderer';

// js-sprite (renderer benchmark, "traditional JS"): each clip is baked once into a WebP sprite sheet + manifest
// (`import-reaction-assets.mjs --format sprite`); ONE shared rAF ticker moves each play's `background-position` to the
// frame elapsed time asks for. No Lottie engine at run time: the cost is decoding the sheet and the style/paint per frame.

export interface SpriteManifest { frames: number; fps: number; columns: number; cell: number }
/** Where a clip's baked sheet is; the presentation layer passes `reactionSprite` (reaction-assets.ts). */
export type SpriteLookup = (key: string, file: ReactionClipFile) => { sheet: string; manifest: string } | null;

export class JsSpriteRenderer extends PlayBook {
  readonly kind = 'js-sprite';
  private readonly ticker: FrameTicker;
  private readonly sprite: SpriteLookup;
  private readonly manifests = new Map<string, Promise<SpriteManifest>>();
  private readonly missing = new Set<string>();

  constructor(opts: RendererOptions & { ticker?: FrameTicker; sprite: SpriteLookup }) {
    super(opts);
    this.ticker = opts.ticker ?? pageTicker();
    this.sprite = opts.sprite;
  }

  override play(r: PlayRequest) {
    // A build without sheets (lottie or svg format) shows the still, as a renderer that cannot start does.
    if (!this.sprite(r.reactKey, r.file)) {
      const what = `${r.reactKey}/${r.file}`;
      if (!this.missing.has(what)) {
        this.missing.add(what);
        this.log('reaction-anim-failed', { reason: `no sprite: ${what}` });
      }
      return null;
    }
    return super.play(r);
  }

  private manifest(url: string): Promise<SpriteManifest> {
    let m = this.manifests.get(url);
    if (!m) {
      m = fetch(url).then((res) => {
        if (!res.ok) throw new Error(`fetch ${res.status}`);
        return res.json() as Promise<SpriteManifest>;
      });
      this.manifests.set(url, m);
      m.catch(() => this.manifests.delete(url));
    }
    return m;
  }

  protected start(r: PlayRequest, ctx: PlayContext): Running {
    const urls = this.sprite(r.reactKey, r.file)!;
    const div = document.createElement('div');
    div.style.cssText = `width:${r.width}px;height:${r.height}px;pointer-events:none;background-repeat:no-repeat`;
    r.host.append(div);
    let stopped = false;
    let off: (() => void) | null = null;
    let startedAt: number | null = null;
    let paused = false;
    let lastNow: number | null = null;
    let pausedAt: number | null = null;
    let shown = -1;
    let m: SpriteManifest | null = null;

    const tick = (now: number): boolean => {
      if (stopped || !m) return false;
      // Pause and resume are measured on the ticker's own clock: the clip continues where it stopped.
      // The pause counts from the last tick before it (the clock only sees ticks), not from the first tick after it.
      if (paused) {
        pausedAt ??= lastNow ?? now;
        return true;
      }
      if (pausedAt !== null) {
        if (startedAt !== null) startedAt += now - pausedAt;
        pausedAt = null;
      }
      startedAt ??= now;
      lastNow = now;
      const elapsed = now - startedAt;
      // A tiny epsilon: at an exact 60 Hz rAF the sum of 16.67 ms steps lands just under a frame boundary and would skip one.
      let frame = Math.floor((elapsed * m.fps) / 1000 + 1e-6);
      if (frame >= m.frames) {
        if (!r.loop) {
          ctx.ended();
          return false;
        }
        frame %= m.frames;
      }
      if (frame !== shown) {
        shown = frame;
        div.style.backgroundPosition = `${-(frame % m.columns) * r.width}px ${-Math.floor(frame / m.columns) * r.height}px`;
        ctx.frame(now);
      }
      return true;
    };

    this.manifest(urls.manifest).then((manifest) => {
      if (stopped) return;
      m = manifest;
      const rows = Math.ceil(manifest.frames / manifest.columns);
      div.style.backgroundImage = `url("${urls.sheet}")`;
      div.style.backgroundSize = `${manifest.columns * r.width}px ${rows * r.height}px`;
      off = this.ticker.add(tick);
    }, (error: unknown) => ctx.failed(error instanceof Error ? error.message : String(error)));

    return {
      stop: () => {
        stopped = true;
        off?.();
        div.remove();
      },
      pause: () => { paused = true; },
      resume: () => { paused = false; },
    };
  }
}
