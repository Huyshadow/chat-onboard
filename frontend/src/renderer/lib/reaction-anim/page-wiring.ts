// The page's reaction composition, made once per page (per factory) on first use. The entries (main.tsx, web/main.tsx) provide
// the factory; the components get what is made here through presentation/reactions/renderer-context.tsx, which only provides.
import type { ReactionRenderer } from './core/renderer';
import type { PowerLimits } from './core/power-ladder';
import type { ReactionRendererFactory } from './core/renderer-factory';
import { createReceiveBudget, unlimitedReceiveBudget, type ReceiveBudget } from './core/receive-budget';
import { withInteractStop } from './decorators/interact-stop-renderer';
import { withPowerLimit, type PowerLimitRenderer } from './decorators/power-limit-renderer';
import { withObservation } from './decorators/observed-renderer';
import type { ReactObserver } from '@shared/observe/event';
import { benchObserver, benchReceive, withBenchLog } from './bench/bench-hooks';
import { withBenchFeedback } from './bench/bench-api';

const pageRenderers = new WeakMap<ReactionRendererFactory, ReactionRenderer>();
// The renderer under the decorators, which the power ladder limits; and the page's current power limits, for what is made later.
const pageRaw = new WeakMap<ReactionRendererFactory, ReactionRenderer>();
const pageLimits = new WeakMap<ReactionRendererFactory, PowerLimits>();
// REACTION_POWER_LADDER=1: the play rules the renderers do not know (hover off, solo), above the bench log.
const pageRules = new WeakMap<ReactionRendererFactory, PowerLimitRenderer>();

const applyRenderLimits = (renderer: ReactionRenderer, l: PowerLimits) => renderer.limit?.({ smallCap: l.smallCap, maxLoaded: l.maxLoaded, addWorkers: l.addWorkers });

/** The power ladder's level changed (power/page-power.ts): the page's renderer and received share take its limits now, or when made. */
export function setPagePowerLimits(factory: ReactionRendererFactory, limits: PowerLimits): void {
  pageLimits.set(factory, limits);
  const renderer = pageRaw.get(factory);
  if (renderer) applyRenderLimits(renderer, limits);
  pageRules.get(factory)?.setRules({ hover: limits.hover, solo: limits.solo });
  pageBudgets.get(factory)?.setLimits(limits.receive);
}

// One renderer per page (per factory), made on the first use so a page with no reactions never starts a worker.
// When the page is observed (the harness), the renderer reports anim.start / anim.end / worker.render; otherwise it is the renderer itself.
// The observer comes from the page's probe (the caller reads it), so this library holds no reference to the renderer's observation seam.
// REACTION_INTERACT_STOP wraps it in the interaction stop policy (off by default: the wrapper is then the renderer itself).
export function pageRenderer(factory: ReactionRendererFactory, observer: ReactObserver | undefined): ReactionRenderer {
  const made = pageRenderers.get(factory);
  if (made) return made;
  const raw = factory.create();
  pageRaw.set(factory, raw);
  const limits = pageLimits.get(factory);
  if (limits) applyRenderLimits(raw, limits);
  // The renderer benchmark's harness logs every play and the policy's stops (bench-hooks.ts); off the harness these are no-ops.
  let renderer: ReactionRenderer = withBenchLog(raw);
  if (factory.config.powerLadder) {
    const rules = withPowerLimit(renderer);
    if (limits) rules.setRules({ hover: limits.hover, solo: limits.solo });
    pageRules.set(factory, rules);
    renderer = rules;
  }
  // The perf bench's ?bench page marks a tap's first frame (bench-api.ts); off it, the renderer itself.
  renderer = withBenchFeedback(renderer);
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
  const limits = pageLimits.get(factory);
  if (limits) budget.setLimits(limits.receive);
  benchReceive(budget);
  pageBudgets.set(factory, budget);
  return budget;
}
