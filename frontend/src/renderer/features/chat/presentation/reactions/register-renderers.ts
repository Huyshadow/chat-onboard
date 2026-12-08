import type { ReactionRendererFactory } from '../../adapters/reaction-anim/renderer-factory';

/**
 * The page entries await this before the first render. In a REACTION_BENCH=1 build it registers the renderer benchmark's
 * renderers (bench-renderers.ts); a shipped build resolves that module to an empty stub (vite.paths.config.ts
 * rendererAliases), so it does nothing, and a REACTION_RENDERER naming one of them falls back to the static icon (the
 * factory logs reaction-renderer-fallback).
 */
export async function loadBenchRenderers(factory: ReactionRendererFactory): Promise<void> {
  (await import('./bench-renderers')).registerBenchRenderers(factory);
}
