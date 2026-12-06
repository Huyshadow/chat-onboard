// The reaction animation load seam (spec 5.7, tests/e2e/reaction/animation-load.spec.ts): with
// window.__REACTION_LOAD_E2E__ set by the test, the page entry loads this module, which exposes
// window.__reactionLoad. It drives the page's renderer the way the chat does (40 small loops + 1 long press) on its
// own fixed layer, outside the app UI. Loaded only when the flag is present: a normal page never downloads it.
import type { PlayHandle, PlayRequest, PlayResult, RendererKind, RendererStats } from '../../adapters/reaction-anim/renderer';
import { ReactionRendererFactory } from '../../adapters/reaction-anim/renderer-factory';
import { reactionAsset } from './reaction-assets';
import './register-renderers';

export interface LoadPlay {
  label: string;
  size: PlayRequest['size'];
  /** null: the renderer refused to start it (cap, reduced motion, worker refused). */
  result: PlayResult | null;
}

export interface LoadRun {
  /** The renderer actually made: a kind that is not registered falls back to 'static'. */
  kind: RendererKind;
  /** performance.now() when the first play was asked for, and when all were stopped. */
  start: number;
  end: number;
  plays: LoadPlay[];
  stats: RendererStats;
  /** What the renderer logged during the run (worker refused, play failed, ...). */
  logs: string[];
}

export interface ReactionLoadBench {
  /** reactionAsset('like', 'center.json') !== null: this build carries the reaction files. */
  readonly assets: boolean;
  /** The kind REACTION_RENDERER (the startup config) actually gets: 'static' when that kind is not registered. */
  rendererKind(): RendererKind;
  run(opts: { small: number; seconds: number; smallPx: number; bigPx: number }): Promise<LoadRun>;
}

declare global {
  interface Window {
    __REACTION_LOAD_E2E__?: boolean;
    __reactionLoad?: ReactionLoadBench;
  }
}

const KEYS = ['like', 'heart', 'haha', 'wow', 'sad', 'angry'];

const host = (layer: HTMLElement, px: number): HTMLElement => {
  const el = document.createElement('span');
  el.style.cssText = `display:inline-block;width:${px}px;height:${px}px;margin:2px;vertical-align:top`;
  layer.append(el);
  return el;
};

export function startReactionLoadBench(): void {
  window.__reactionLoad = {
    assets: reactionAsset('like', 'center.json') !== null,
    rendererKind() {
      // Workers start lazily on the first play, so making and dropping one here starts nothing.
      const renderer = ReactionRendererFactory.create(ReactionRendererFactory.fromEnvironment(), { log: () => {} });
      const { kind } = renderer;
      renderer.dispose();
      return kind;
    },
    async run({ small, seconds, smallPx, bigPx }) {
      const logs: string[] = [];
      const log = (event: string, f?: object) => logs.push(`${event} ${JSON.stringify(f ?? {})}`);
      const renderer = ReactionRendererFactory.create(ReactionRendererFactory.fromEnvironment(), { log });
      const layer = document.createElement('div');
      layer.dataset.testid = 'reaction-load-layer';
      layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#fff;overflow:hidden;padding:8px';
      document.body.append(layer);

      const keys = KEYS.filter((k) => reactionAsset(k, 'center.json') !== null);
      const started: { label: string; size: PlayRequest['size']; handle: PlayHandle | null }[] = [];
      const start = performance.now();
      for (let i = 0; i < small; i++) {
        const key = keys[i % keys.length] as string;
        const src = reactionAsset(key, 'center.json') as string;
        const handle = renderer.play({ host: host(layer, smallPx), reactKey: key, file: 'center.json', src, width: smallPx, height: smallPx, loop: true, size: 'small' });
        started.push({ label: `small#${i} ${key}/center.json`, size: 'small', handle });
      }
      // One long press: effect under activate, one group, both in the same host (as ReactionLottie stacks them).
      const big = host(layer, bigPx);
      big.style.position = 'relative';
      for (const file of ['effect.json', 'activate.json'] as const) {
        const src = reactionAsset('like', file);
        if (!src) continue;
        const handle = renderer.play({ host: big, reactKey: 'like', file, src, width: bigPx, height: bigPx, loop: false, size: 'big', group: 'load-big' });
        started.push({ label: `big like/${file}`, size: 'big', handle });
      }

      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      for (const s of started) s.handle?.stop();
      const end = performance.now();
      const plays = await Promise.all(started.map(async (s) => ({ label: s.label, size: s.size, result: s.handle ? await s.handle.done : null })));
      const stats = renderer.stats();
      renderer.dispose();
      layer.remove();
      return { kind: renderer.kind, start, end, plays, stats, logs };
    },
  };
}
