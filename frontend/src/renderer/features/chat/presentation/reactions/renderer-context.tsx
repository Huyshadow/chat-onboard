import { createContext, useContext } from 'react';
import type { ReactionRenderer } from '../../adapters/reaction-anim/renderer';
import { ReactionRendererFactory } from '../../adapters/reaction-anim/renderer-factory';

let pageRenderer: ReactionRenderer | null = null;

// One renderer per page, made on the first use so a page with no reactions never starts a worker.
const pageDefault = () => (pageRenderer ??= ReactionRendererFactory.create(ReactionRendererFactory.fromEnvironment()));

/** Tests and the bench page provide their own renderer; everyone else gets the page's one. */
export const ReactionRendererContext = createContext<ReactionRenderer | null>(null);

export function useReactionRenderer(): ReactionRenderer {
  return useContext(ReactionRendererContext) ?? pageDefault();
}
