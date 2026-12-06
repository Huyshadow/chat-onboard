import { beforeEach, describe, expect, it, vi } from 'vitest';

const FACTORY = '../../src/renderer/features/chat/adapters/reaction-anim/renderer-factory';
const REGISTER = '../../src/renderer/features/chat/presentation/reactions/register-renderers';
const BENCH_KINDS = ['cached-blit-shared', 'tlottie', 'lottie-svg', 'lottie-canvas', 'js-sprite'] as const;

type Factory = typeof import('../../src/renderer/features/chat/adapters/reaction-anim/renderer-factory');
type Register = typeof import('../../src/renderer/features/chat/presentation/reactions/register-renderers');

beforeEach(() => { vi.resetModules(); });

// A shipped build has only the default engine; the benchmark's renderers (and their chunks and the sprite set) come in only
// with a REACTION_BENCH=1 build. Vitest resolves the real module, like a bench build.
describe('bench renderers', () => {
  it('the factory alone makes only thorvg-worker and thorvg-main; a bench kind falls back to static', async () => {
    const { ReactionRendererFactory, StaticRenderer } = await import(FACTORY) as Factory;
    const log = vi.fn();
    expect(ReactionRendererFactory.create('thorvg-worker', { log })).not.toBeInstanceOf(StaticRenderer);
    expect(ReactionRendererFactory.create('thorvg-main', { log })).not.toBeInstanceOf(StaticRenderer);
    for (const kind of BENCH_KINDS) expect(ReactionRendererFactory.create(kind, { log }), kind).toBeInstanceOf(StaticRenderer);
  });

  it('loadBenchRenderers() registers every bench kind in a bench build', async () => {
    const { ReactionRendererFactory, StaticRenderer } = await import(FACTORY) as Factory;
    const { loadBenchRenderers } = await import(REGISTER) as Register;
    await loadBenchRenderers();
    for (const kind of BENCH_KINDS) {
      const r = ReactionRendererFactory.create(kind);
      expect(r, kind).not.toBeInstanceOf(StaticRenderer);
      expect(r.kind).toBe(kind);
      r.dispose();
    }
  });
});
