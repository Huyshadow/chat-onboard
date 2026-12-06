import { createContext, useContext } from 'react';
import type { ReactionRenderer } from '../../adapters/reaction-anim/renderer';
import { ReactionRendererFactory } from '../../adapters/reaction-anim/renderer-factory';
import { withObservation } from '../../adapters/reaction-anim/observed-renderer';
import { pageProbe } from '@renderer/observe/probe';
import './register-renderers';

let pageRenderer: ReactionRenderer | null = null;

// One renderer per page, made on the first use so a page with no reactions never starts a worker.
// When the page is observed (the harness), the renderer reports anim.start / anim.end / worker.render; otherwise it is the renderer itself.
const pageDefault = () => (pageRenderer ??= withObservation(ReactionRendererFactory.create(ReactionRendererFactory.fromEnvironment()), pageProbe()));

/** Tests and the bench page provide their own renderer; everyone else gets the page's one. */
export const ReactionRendererContext = createContext<ReactionRenderer | null>(null);

export function useReactionRenderer(): ReactionRenderer {
  return useContext(ReactionRendererContext) ?? pageDefault();
}
