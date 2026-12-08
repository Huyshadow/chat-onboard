// Renderer benchmark, harness only (window.__REACTION_LOAD_E2E__, set by the bench spec's init script): the page renderer's
// play results and the interaction policy's stop/pause events, kept on window.__reactionBench for the spec to read after a
// run in the real chat. Off the harness both functions hand back what they were given: nothing is wrapped or recorded.
import type { ReactObserver } from '@shared/observe/event';
import type { PlayHandle, PlayRequest, PlayResult, ReactionRenderer, RendererKind, RendererStats } from '../../adapters/reaction-anim/renderer';

export interface BenchPlay { kind: RendererKind; file: PlayRequest['file']; size: PlayRequest['size']; reactKey: string; at: number; result: PlayResult }
export interface ReactionBench {
  plays: BenchPlay[];
  events: Record<string, unknown>[];
  /** cached-blit-shared's frame cache stats; null for other kinds. */
  cache(): unknown;
  /** The page's received-play share: played, dropped, peak at once (receive-budget.ts); null until a received tap asked. */
  receive?(): unknown;
  /** The renderer's own counts: plays now, refused, failed and, for a worker renderer, its pool now and at its largest. */
  renderer?(): unknown;
}

declare global {
  interface Window {
    __REACTION_LOAD_E2E__?: boolean;
    __reactionBench?: ReactionBench;
  }
}

const on = () => globalThis.window?.__REACTION_LOAD_E2E__ === true;
const bench = (): ReactionBench => (window.__reactionBench ??= { plays: [], events: [], cache: () => null });

export function withBenchLog(renderer: ReactionRenderer): ReactionRenderer {
  if (!on()) return renderer;
  const b = bench();
  const withCache = renderer as ReactionRenderer & { cacheStats?: () => unknown };
  if (withCache.cacheStats) b.cache = () => withCache.cacheStats!();
  b.renderer = () => renderer.stats();
  return {
    get kind() { return renderer.kind; },
    play(r: PlayRequest): PlayHandle | null {
      const at = performance.now();
      const handle = renderer.play(r);
      void handle?.done.then((result) => b.plays.push({ kind: renderer.kind, file: r.file, size: r.size, reactKey: r.reactKey, at, result }));
      return handle;
    },
    stats(): RendererStats { return renderer.stats(); },
    dispose(): void { renderer.dispose(); },
  };
}

/** An observer for the interaction policy: records interact.* and forwards every event to the page probe (if any). */
export function benchObserver(probe: ReactObserver | undefined): ReactObserver | undefined {
  if (!on()) return probe;
  const b = bench();
  return {
    emit(event, fields) {
      if (event.startsWith('interact.')) b.events.push({ event, ...fields });
      probe?.emit(event, fields);
    },
  };
}

/** The page's received-play budget, for the storm bench to read: played, dropped and the most at once. */
export function benchReceive(budget: { stats(): unknown }): void {
  if (on()) bench().receive = () => budget.stats();
}
