import { createContext, useContext } from 'react';
import type { ReactionRenderer } from '../../adapters/reaction-anim/renderer';
import { ReactionRendererFactory } from '../../adapters/reaction-anim/renderer-factory';
import { withInteractStop } from '../../adapters/reaction-anim/interact-stop-renderer';
import { withObservation } from '../../adapters/reaction-anim/observed-renderer';
import { pageProbe } from '@renderer/observe/probe';
import './register-renderers';

let pageRenderer: ReactionRenderer | null = null;

// One renderer per page, made on the first use so a page with no reactions never starts a worker.
// When the page is observed (the harness), the renderer reports anim.start / anim.end / worker.render; otherwise it is the renderer itself.
// REACTION_INTERACT_STOP wraps it in the interaction stop policy (off by default: the wrapper is then the renderer itself).
const pageDefault = () => {
  if (pageRenderer) return pageRenderer;
  const probe = pageProbe();
  const made = ReactionRendererFactory.create(ReactionRendererFactory.fromEnvironment());
  const policy = withInteractStop(made, ReactionRendererFactory.config().interactStop, probe ? { observe: probe } : {});
  pageRenderer = withObservation(policy, probe);
  return pageRenderer;
};

/** Tests and the bench page provide their own renderer; everyone else gets the page's one. */
export const ReactionRendererContext = createContext<ReactionRenderer | null>(null);

export function useReactionRenderer(): ReactionRenderer {
  return useContext(ReactionRendererContext) ?? pageDefault();
}
