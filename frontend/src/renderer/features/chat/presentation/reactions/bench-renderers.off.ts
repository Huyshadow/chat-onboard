import type { ReactionRendererFactory } from '../../adapters/reaction-anim/renderer-factory';

// A shipped build's stand-in for bench-renderers.ts (vite.paths.config.ts rendererAliases): registers nothing, references no files.
export function registerBenchRenderers(_factory: ReactionRendererFactory): void {}
