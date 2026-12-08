import { CachedBlitRenderer } from '../../adapters/reaction-anim/cached-blit-renderer';
import { lottieWorkerRenderer, rawMainRenderer, rawWorkerRenderer } from '../../adapters/reaction-anim/engine-workers';
import { JsSpriteRenderer } from '../../adapters/reaction-anim/js-sprite-renderer';
import { LottieWebRenderer } from '../../adapters/reaction-anim/lottie-web-renderer';
import { ReactionRendererFactory } from '../../adapters/reaction-anim/renderer-factory';
import { TLottieRenderer } from '../../adapters/reaction-anim/tlottie-renderer';

/**
 * The renderer benchmark's renderers beyond the shipped engine (docs/superpowers/specs/2026-12-06-reaction-renderer-benchmark-design.md).
 * Only a REACTION_BENCH=1 build loads this module (register-renderers.ts), so a shipped build carries none of their chunks
 * (lottie-web, tlottie and its wasm, the lottie-web and raw workers) and none of the baked sprite sheets (~21 MB): `pnpm bench:bytes` shows the difference.
 */

// The renderer has no vite/client types; the glob form used here (reaction-assets.ts declares the eager one).
const sprites = new Map<string, string>(
  Object.entries(import.meta.glob('../../../../assets/reactions/*/*.sprite.*', { eager: true, query: '?url&no-inline', import: 'default' }))
    .map(([file, url]) => [file.split('/').slice(-2).join('/'), url]),
);

/** js-sprite: the baked sheet and manifest of a clip, or null when this build has none (format lottie/svg). */
export function reactionSprite(key: string, file: 'hover.json' | 'center.json' | 'around.json' | 'effect.json' | 'activate.json'): { sheet: string; manifest: string } | null {
  const clip = file.slice(0, -'.json'.length);
  const sheet = sprites.get(`${key}/${clip}.sprite.webp`);
  const manifest = sprites.get(`${key}/${clip}.sprite.json`);
  return sheet && manifest ? { sheet, manifest } : null;
}

ReactionRendererFactory.register('cached-blit-shared', (opts) => new CachedBlitRenderer(opts));
ReactionRendererFactory.register('tlottie', (opts) => new TLottieRenderer(opts));
ReactionRendererFactory.register('lottie-svg', (opts) => new LottieWebRenderer({ ...opts, mode: 'svg' }));
ReactionRendererFactory.register('lottie-canvas', (opts) => new LottieWebRenderer({ ...opts, mode: 'canvas' }));
ReactionRendererFactory.register('lottie-worker', lottieWorkerRenderer);
ReactionRendererFactory.register('raw-worker', rawWorkerRenderer);
ReactionRendererFactory.register('raw-main', rawMainRenderer);
// js-sprite needs this build's asset lookup, which an adapter may not import: registered here, in the presentation layer.
ReactionRendererFactory.register('js-sprite', (opts) => new JsSpriteRenderer({ ...opts, sprite: reactionSprite }));
