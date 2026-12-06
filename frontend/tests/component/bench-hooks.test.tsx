import { afterEach, describe, expect, it, vi } from 'vitest';
import { benchObserver, withBenchLog } from '../../src/renderer/features/chat/presentation/reactions/bench-hooks';
import type { PlayResult, ReactionRenderer } from '../../src/renderer/features/chat/adapters/reaction-anim/renderer';

const result: PlayResult = { outcome: 'ended', frames: 10, ms: 166, firstPlay: true };
const inner = (): ReactionRenderer & { cacheStats(): object } => ({
  kind: 'cached-blit-shared',
  play: () => ({ stop: () => {}, done: Promise.resolve(result) }),
  stats: () => ({ small: 0, big: 0, refused: 0, failed: 0 }),
  dispose: () => {},
  cacheStats: () => ({ hits: 3 }),
});
afterEach(() => { delete window.__REACTION_LOAD_E2E__; delete window.__reactionBench; });

describe('bench hooks', () => {
  it('off the harness: the renderer itself, no observer', () => {
    const r = inner();
    expect(withBenchLog(r)).toBe(r);
    expect(benchObserver(undefined)).toBeUndefined();
  });

  it('in the harness: every play result logged with its clip and start time; cache stats readable', async () => {
    window.__REACTION_LOAD_E2E__ = true;
    const r = withBenchLog(inner());
    const host = document.createElement('div');
    r.play({ host, reactKey: 'like', file: 'hover.json', src: '/x', width: 32, height: 32, loop: true, size: 'small' })!;
    await Promise.resolve();
    await Promise.resolve();
    expect(window.__reactionBench!.plays).toEqual([expect.objectContaining({ kind: 'cached-blit-shared', file: 'hover.json', size: 'small', at: expect.any(Number), result })]);
    expect(window.__reactionBench!.cache()).toEqual({ hits: 3 });
  });

  it('the observer records interact.* events and forwards everything to the page probe', () => {
    window.__REACTION_LOAD_E2E__ = true;
    const probe = { emit: vi.fn() };
    const o = benchObserver(probe)!;
    o.emit('interact.stop', { reason: 'tap', at: 5 });
    o.emit('anim.end', { x: 1 });
    expect(window.__reactionBench!.events).toEqual([{ event: 'interact.stop', reason: 'tap', at: 5 }]);
    expect(probe.emit).toHaveBeenCalledTimes(2);
  });
});
