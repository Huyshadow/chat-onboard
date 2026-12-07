import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactionRenderer } from '../../src/renderer/features/chat/adapters/reaction-anim/renderer';
import { DEFAULT_REACTION_CONFIG } from '../../src/shared/reaction-config';

const FACTORY = '../../src/renderer/features/chat/adapters/reaction-anim/renderer-factory';
const THORVG = '../../src/renderer/features/chat/adapters/reaction-anim/thorvg-worker-renderer';
const CONTEXT = '../../src/renderer/features/chat/presentation/reactions/renderer-context';

// The registry is module state: a fresh module per test keeps one test's register() out of the next.
async function load() {
  const factory = await import(FACTORY) as typeof import('../../src/renderer/features/chat/adapters/reaction-anim/renderer-factory');
  const thorvg = await import(THORVG) as typeof import('../../src/renderer/features/chat/adapters/reaction-anim/thorvg-worker-renderer');
  return { ...factory, ...thorvg };
}

class CssRenderer implements ReactionRenderer {
  readonly kind = 'css';
  play() { return null; }
  stats() { return { small: 0, big: 0, refused: 0, failed: 0 }; }
  dispose() {}
}

beforeEach(() => { vi.resetModules(); });
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, '', '/');
});

describe('ReactionRendererFactory', () => {
  it('create() with no kind → ThorvgWorkerRenderer', async () => {
    const { ReactionRendererFactory, ThorvgWorkerRenderer } = await load();
    expect(ReactionRendererFactory.DEFAULT).toBe('thorvg-worker');
    const renderer = ReactionRendererFactory.create();
    expect(renderer).toBeInstanceOf(ThorvgWorkerRenderer);
    expect(renderer.kind).toBe('thorvg-worker');
  });

  it("create('css') before it is registered → StaticRenderer", async () => {
    const { ReactionRendererFactory, StaticRenderer } = await load();
    const log = vi.fn();
    expect(ReactionRendererFactory.create('css', { log })).toBeInstanceOf(StaticRenderer);
    expect(ReactionRendererFactory.create('css', { log })).toBeInstanceOf(StaticRenderer);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('register then create returns the registered class', async () => {
    const { ReactionRendererFactory } = await load();
    const make = vi.fn(() => new CssRenderer());
    ReactionRendererFactory.register('css', make);
    const opts = { dpr: () => 3 };
    expect(ReactionRendererFactory.create('css', opts)).toBeInstanceOf(CssRenderer);
    // The startup config's REACTION_WORKERS and the pool's ceiling (REACTION_WORKERS_MAX within the cores) ride along.
    expect(make).toHaveBeenCalledWith({ ...opts, workers: 2, maxWorkers: ReactionRendererFactory.maxWorkers() });
  });

  it('maker throws → StaticRenderer', async () => {
    const { ReactionRendererFactory, StaticRenderer } = await load();
    ReactionRendererFactory.register('css', () => { throw new Error('no css'); });
    const log = vi.fn();
    expect(ReactionRendererFactory.create('css', { log })).toBeInstanceOf(StaticRenderer);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('fromEnvironment is the configured renderer (startup config), default thorvg-worker', async () => {
    const { ReactionRendererFactory } = await load();
    expect(ReactionRendererFactory.fromEnvironment()).toBe('thorvg-worker');
    ReactionRendererFactory.configure({ renderer: 'static', workers: 3, maxWorkers: 4, interactStop: true, receiveLimit: true, receivePlay: 'trailing', receiveCooldownMs: 2000 });
    expect(ReactionRendererFactory.fromEnvironment()).toBe('static');
    expect(ReactionRendererFactory.config()).toEqual({ renderer: 'static', workers: 3, maxWorkers: 4, interactStop: true, receiveLimit: true, receivePlay: 'trailing', receiveCooldownMs: 2000 });
  });

  it('the URL no longer picks the renderer', async () => {
    const { ReactionRendererFactory } = await load();
    window.history.replaceState(null, '', '/?reactionRenderer=static');
    expect(ReactionRendererFactory.fromEnvironment()).toBe('thorvg-worker');
  });

  it('StaticRenderer.play → null', async () => {
    const { StaticRenderer } = await load();
    const renderer = new StaticRenderer();
    expect(renderer.kind).toBe('static');
    const host = document.createElement('div');
    expect(renderer.play({ host, reactKey: 'like', file: 'center.json', src: '/x.json', width: 24, height: 24, loop: false, size: 'small' })).toBeNull();
    expect(host.childElementCount).toBe(0);
    expect(renderer.stats()).toEqual({ small: 0, big: 0, refused: 0, failed: 0 });
  });
});

describe('useReactionRenderer', () => {
  async function loadContext() {
    return await import(CONTEXT) as typeof import('../../src/renderer/features/chat/presentation/reactions/renderer-context');
  }

  it('returns the provided renderer', async () => {
    const { ReactionRendererContext, useReactionRenderer } = await loadContext();
    const mine = new CssRenderer();
    let seen: ReactionRenderer | undefined;
    const Probe = () => { seen = useReactionRenderer(); return null; };
    render(<ReactionRendererContext.Provider value={mine}><Probe /></ReactionRendererContext.Provider>);
    expect(seen).toBe(mine);
  });

  it('without a provider, makes one page renderer from the environment, once', async () => {
    const { ReactionRendererFactory } = await import(FACTORY) as typeof import('../../src/renderer/features/chat/adapters/reaction-anim/renderer-factory');
    ReactionRendererFactory.configure({ renderer: 'static', workers: 2, maxWorkers: 4, interactStop: false, receiveLimit: true, receivePlay: 'trailing', receiveCooldownMs: 2000 });
    const { useReactionRenderer } = await loadContext();
    const seen: ReactionRenderer[] = [];
    const Probe = () => { seen.push(useReactionRenderer()); return null; };
    render(<><Probe /><Probe /></>);
    expect(seen).toHaveLength(2);
    expect(seen[0]!.kind).toBe('static');
    expect(seen[1]).toBe(seen[0]);
  });
  it('the pool ceiling is REACTION_WORKERS_MAX within half the cores, never under REACTION_WORKERS', async () => {
    const { ReactionRendererFactory } = await load();
    const cores = (n: number) => vi.spyOn(globalThis.navigator, 'hardwareConcurrency', 'get').mockReturnValue(n);
    try {
      ReactionRendererFactory.configure({ ...DEFAULT_REACTION_CONFIG, workers: 2, maxWorkers: 4 });
      cores(16);
      expect(ReactionRendererFactory.maxWorkers()).toBe(4);
      cores(6);
      expect(ReactionRendererFactory.maxWorkers()).toBe(3);
      cores(2);
      expect(ReactionRendererFactory.maxWorkers()).toBe(2);
      ReactionRendererFactory.configure({ ...DEFAULT_REACTION_CONFIG, workers: 2, maxWorkers: 2 });
      cores(16);
      expect(ReactionRendererFactory.maxWorkers()).toBe(2);
    } finally {
      vi.restoreAllMocks();
      ReactionRendererFactory.configure(DEFAULT_REACTION_CONFIG);
    }
  });
});
