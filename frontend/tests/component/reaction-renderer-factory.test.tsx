import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactionRenderer } from '../../src/renderer/features/chat/adapters/reaction-anim/renderer';
import { ReactionRendererFactory, StaticRenderer } from '../../src/renderer/features/chat/adapters/reaction-anim/renderer-factory';
import { ThorvgWorkerRenderer } from '../../src/renderer/features/chat/adapters/reaction-anim/thorvg-worker-renderer';
import { ReactionFactoryContext, ReactionRendererContext, useReactionConfig, useReactionRenderer } from '../../src/renderer/features/chat/presentation/reactions/renderer-context';
import { DEFAULT_REACTION_CONFIG } from '../../src/shared/reaction-config';

class CssRenderer implements ReactionRenderer {
  readonly kind = 'css';
  play() { return null; }
  stats() { return { small: 0, big: 0, refused: 0, failed: 0 }; }
  dispose() {}
}

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, '', '/');
});

describe('ReactionRendererFactory', () => {
  it('create() with no kind → ThorvgWorkerRenderer', () => {
    expect(ReactionRendererFactory.DEFAULT).toBe('thorvg-worker');
    const renderer = new ReactionRendererFactory().create();
    expect(renderer).toBeInstanceOf(ThorvgWorkerRenderer);
    expect(renderer.kind).toBe('thorvg-worker');
  });

  it("create('css') before it is registered → StaticRenderer", () => {
    const factory = new ReactionRendererFactory();
    const log = vi.fn();
    expect(factory.create('css', { log })).toBeInstanceOf(StaticRenderer);
    expect(factory.create('css', { log })).toBeInstanceOf(StaticRenderer);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('register then create returns the registered class', () => {
    const factory = new ReactionRendererFactory();
    const make = vi.fn(() => new CssRenderer());
    factory.register('css', make);
    const opts = { dpr: () => 3 };
    expect(factory.create('css', opts)).toBeInstanceOf(CssRenderer);
    // The startup config's REACTION_WORKERS and the pool's ceiling (REACTION_WORKERS_MAX within the cores) ride along.
    expect(make).toHaveBeenCalledWith({ ...opts, workers: 2, maxWorkers: factory.maxWorkers(), workerClock: 'raf' });
  });

  it('a register on one factory does not reach another', () => {
    const one = new ReactionRendererFactory();
    one.register('css', () => new CssRenderer());
    expect(new ReactionRendererFactory().create('css', { log: () => {} })).toBeInstanceOf(StaticRenderer);
  });

  it("every renderer gets the factory's defaults (the harness flag); create's own options win", () => {
    const factory = new ReactionRendererFactory(DEFAULT_REACTION_CONFIG, { harness: true, dpr: () => 1 });
    const make = vi.fn(() => new CssRenderer());
    factory.register('css', make);
    const dpr = () => 2;
    factory.create('css', { dpr });
    expect(make).toHaveBeenCalledWith({ harness: true, dpr, workers: 2, maxWorkers: factory.maxWorkers(), workerClock: 'raf' });
  });

  it('maker throws → StaticRenderer', () => {
    const factory = new ReactionRendererFactory();
    factory.register('css', () => { throw new Error('no css'); });
    const log = vi.fn();
    expect(factory.create('css', { log })).toBeInstanceOf(StaticRenderer);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('create() with no kind makes the configured renderer (startup config), default thorvg-worker', () => {
    expect(new ReactionRendererFactory().config.renderer).toBe('thorvg-worker');
    const config = { ...DEFAULT_REACTION_CONFIG, renderer: 'static' as const, workers: 3, interactStop: true };
    const factory = new ReactionRendererFactory(config);
    expect(factory.create().kind).toBe('static');
    expect(factory.config).toEqual(config);
  });

  it('the URL no longer picks the renderer', () => {
    window.history.replaceState(null, '', '/?reactionRenderer=static');
    expect(new ReactionRendererFactory().create().kind).toBe('thorvg-worker');
  });

  it('StaticRenderer.play → null', () => {
    const renderer = new StaticRenderer();
    expect(renderer.kind).toBe('static');
    const host = document.createElement('div');
    expect(renderer.play({ host, reactKey: 'like', file: 'center.json', src: '/x.json', width: 24, height: 24, loop: false, size: 'small' })).toBeNull();
    expect(host.childElementCount).toBe(0);
    expect(renderer.stats()).toEqual({ small: 0, big: 0, refused: 0, failed: 0 });
  });
});

describe('useReactionRenderer', () => {
  it('returns the provided renderer', () => {
    const mine = new CssRenderer();
    let seen: ReactionRenderer | undefined;
    const Probe = () => { seen = useReactionRenderer(); return null; };
    render(<ReactionRendererContext.Provider value={mine}><Probe /></ReactionRendererContext.Provider>);
    expect(seen).toBe(mine);
  });

  it("without a renderer provider, makes one page renderer from the page's factory, once", () => {
    const factory = new ReactionRendererFactory({ ...DEFAULT_REACTION_CONFIG, renderer: 'static' });
    const seen: ReactionRenderer[] = [];
    const Probe = () => { seen.push(useReactionRenderer()); return null; };
    render(<ReactionFactoryContext.Provider value={factory}><Probe /><Probe /></ReactionFactoryContext.Provider>);
    expect(seen).toHaveLength(2);
    expect(seen[0]!.kind).toBe('static');
    expect(seen[1]).toBe(seen[0]);
  });
  it("useReactionConfig is the page factory's config, the default without a provider", () => {
    const config = { ...DEFAULT_REACTION_CONFIG, countBump: false };
    const seen: unknown[] = [];
    const Probe = () => { seen.push(useReactionConfig()); return null; };
    render(<><Probe /><ReactionFactoryContext.Provider value={new ReactionRendererFactory(config)}><Probe /></ReactionFactoryContext.Provider></>);
    expect(seen).toEqual([DEFAULT_REACTION_CONFIG, config]);
  });

  it('the pool ceiling is REACTION_WORKERS_MAX within half the cores, never under REACTION_WORKERS', () => {
    const cores = (n: number) => vi.spyOn(globalThis.navigator, 'hardwareConcurrency', 'get').mockReturnValue(n);
    try {
      const factory = new ReactionRendererFactory({ ...DEFAULT_REACTION_CONFIG, workers: 2, maxWorkers: 4 });
      cores(16);
      expect(factory.maxWorkers()).toBe(4);
      cores(6);
      expect(factory.maxWorkers()).toBe(3);
      cores(2);
      expect(factory.maxWorkers()).toBe(2);
      cores(16);
      expect(new ReactionRendererFactory({ ...DEFAULT_REACTION_CONFIG, workers: 2, maxWorkers: 2 }).maxWorkers()).toBe(2);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
