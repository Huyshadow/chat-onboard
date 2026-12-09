// The page's reaction composition, made once per page (per factory) on first use. The entries (main.tsx, web/main.tsx) provide
// the factory; the components get what is made here through presentation/reactions/renderer-context.tsx, which only provides.
import type { ReactionRenderer } from './core/renderer';
import type { ReactionRendererFactory } from './core/renderer-factory';
import { createReceiveBudget, unlimitedReceiveBudget, type ReceiveBudget } from './core/receive-budget';
import { withInteractStop } from './decorators/interact-stop-renderer';
import { withObservation } from './decorators/observed-renderer';
import type { ReactObserver } from '@shared/observe/event';
import { benchObserver, benchReceive, withBenchLog } from './bench/bench-hooks';

const pageRenderers = new WeakMap<ReactionRendererFactory, ReactionRenderer>();

// One renderer per page (per factory), made on the first use so a page with no reactions never starts a worker.
// When the page is observed (the harness), the renderer reports anim.start / anim.end / worker.render; otherwise it is the renderer itself.
// The observer comes from the page's probe (the caller reads it), so this library holds no reference to the renderer's observation seam.
// REACTION_INTERACT_STOP wraps it in the interaction stop policy (off by default: the wrapper is then the renderer itself).
export function pageRenderer(factory: ReactionRendererFactory, observer: ReactObserver | undefined): ReactionRenderer {
  const made = pageRenderers.get(factory);
  if (made) return made;
  // The renderer benchmark's harness logs every play and the policy's stops (bench-hooks.ts); off the harness these are no-ops.
  const renderer = withBenchLog(factory.create());
  const observe = benchObserver(observer);
  const policy = withInteractStop(renderer, factory.config.interactStop, observe ? { observe } : {});
  const page = withObservation(policy, observer);
  pageRenderers.set(factory, page);
  return page;
}

const pageBudgets = new WeakMap<ReactionRendererFactory, ReceiveBudget>();

/** One budget per page (per factory); the bench reads its stats. */
export function pageReceiveBudget(factory: ReactionRendererFactory): ReceiveBudget {
  const made = pageBudgets.get(factory);
  if (made) return made;
  const budget = factory.config.receiveLimit ? createReceiveBudget() : unlimitedReceiveBudget();
  benchReceive(budget);
  pageBudgets.set(factory, budget);
  return budget;
}
