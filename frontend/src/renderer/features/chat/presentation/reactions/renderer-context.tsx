import { createContext, useContext } from 'react';
import type { ReactionConfig } from '@shared/reaction-config';
import type { ReactionRenderer } from '@renderer/lib/reaction-anim/core/renderer';
import { ReactionRendererFactory } from '@renderer/lib/reaction-anim/core/renderer-factory';
import { withInteractStop } from '@renderer/lib/reaction-anim/decorators/interact-stop-renderer';
import { withObservation } from '@renderer/lib/reaction-anim/decorators/observed-renderer';
import { pageProbe } from '@renderer/observe/probe';
import { benchObserver, withBenchLog } from '@renderer/lib/reaction-anim/bench/bench-hooks';

/**
 * The page's renderer factory, made by the page entry (main.tsx, web/main.tsx) with the startup config. Without a provider
 * (tests) it is one with the default config.
 */
export const ReactionFactoryContext = createContext(new ReactionRendererFactory());

export const useReactionFactory = (): ReactionRendererFactory => useContext(ReactionFactoryContext);

/** The REACTION_* startup config. */
export const useReactionConfig = (): ReactionConfig => useReactionFactory().config;

const pageRenderers = new WeakMap<ReactionRendererFactory, ReactionRenderer>();

// One renderer per page (per factory), made on the first use so a page with no reactions never starts a worker.
// When the page is observed (the harness), the renderer reports anim.start / anim.end / worker.render; otherwise it is the renderer itself.
// REACTION_INTERACT_STOP wraps it in the interaction stop policy (off by default: the wrapper is then the renderer itself).
const pageDefault = (factory: ReactionRendererFactory) => {
  const made = pageRenderers.get(factory);
  if (made) return made;
  const probe = pageProbe();
  // The renderer benchmark's harness logs every play and the policy's stops (bench-hooks.ts); off the harness these are no-ops.
  const renderer = withBenchLog(factory.create());
  const observe = benchObserver(probe);
  const policy = withInteractStop(renderer, factory.config.interactStop, observe ? { observe } : {});
  const page = withObservation(policy, probe);
  pageRenderers.set(factory, page);
  return page;
};

/** Tests and the bench page provide their own renderer; everyone else gets the page's one. */
export const ReactionRendererContext = createContext<ReactionRenderer | null>(null);

export function useReactionRenderer(): ReactionRenderer {
  const factory = useReactionFactory();
  return useContext(ReactionRendererContext) ?? pageDefault(factory);
}
