import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactionRenderer } from '../../src/renderer/features/chat/adapters/reaction-anim/renderer';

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
    expect(make).toHaveBeenCalledWith({ ...opts, workers: 2 }); // the startup config's REACTION_WORKERS rides along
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
    ReactionRendererFactory.configure({ renderer: 'static', workers: 3, interactStop: true, receiveLimit: true, receivePlay: 'trailing' });
    expect(ReactionRendererFactory.fromEnvironment()).toBe('static');
    expect(ReactionRendererFactory.config()).toEqual({ renderer: 'static', workers: 3, interactStop: true, receiveLimit: true, receivePlay: 'trailing' });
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
    ReactionRendererFactory.configure({ renderer: 'static', workers: 2, interactStop: false, receiveLimit: true, receivePlay: 'trailing' });
    const { useReactionRenderer } = await loadContext();
    const seen: ReactionRenderer[] = [];
    const Probe = () => { seen.push(useReactionRenderer()); return null; };
    render(<><Probe /><Probe /></>);
    expect(seen).toHaveLength(2);
    expect(seen[0]!.kind).toBe('static');
    expect(seen[1]).toBe(seen[0]);
  });
});
