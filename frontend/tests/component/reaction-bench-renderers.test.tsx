import { describe, expect, it, vi } from 'vitest';
import { ReactionRendererFactory, StaticRenderer } from '../../src/renderer/features/chat/adapters/reaction-anim/renderer-factory';
import { loadBenchRenderers } from '../../src/renderer/features/chat/presentation/reactions/register-renderers';

const BENCH_KINDS = ['cached-blit-shared', 'tlottie', 'lottie-svg', 'lottie-canvas', 'js-sprite'] as const;


// A shipped build has only the default engine; the benchmark's renderers (and their chunks and the sprite set) come in only
// with a REACTION_BENCH=1 build. Vitest resolves the real module, like a bench build.
describe('bench renderers', () => {
  it('the factory alone makes only thorvg-worker and thorvg-main; a bench kind falls back to static', () => {
    const factory = new ReactionRendererFactory();
    const log = vi.fn();
    expect(factory.create('thorvg-worker', { log })).not.toBeInstanceOf(StaticRenderer);
    expect(factory.create('thorvg-main', { log })).not.toBeInstanceOf(StaticRenderer);
    for (const kind of BENCH_KINDS) expect(factory.create(kind, { log }), kind).toBeInstanceOf(StaticRenderer);
  });

  it('loadBenchRenderers(factory) registers every bench kind in a bench build', async () => {
    const factory = new ReactionRendererFactory();
    await loadBenchRenderers(factory);
    for (const kind of BENCH_KINDS) {
      const r = factory.create(kind);
      expect(r, kind).not.toBeInstanceOf(StaticRenderer);
      expect(r.kind).toBe(kind);
      r.dispose();
    }
  });
});
