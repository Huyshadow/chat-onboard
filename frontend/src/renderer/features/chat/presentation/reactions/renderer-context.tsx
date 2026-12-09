import { createContext, useContext } from 'react';
import type { ReactionConfig } from '@shared/reaction-config';
import type { ReactionRenderer } from '@renderer/lib/reaction-anim/core/renderer';
import { ReactionRendererFactory } from '@renderer/lib/reaction-anim/core/renderer-factory';
import { pageRenderer } from '@renderer/lib/reaction-anim/page-wiring';
import { usePageProbe } from '../shared/page-probe-context';

/**
 * The page's renderer factory, made by the page entry (main.tsx, web/main.tsx) with the startup config. Without a provider
 * (tests) it is one with the default config.
 */
export const ReactionFactoryContext = createContext(new ReactionRendererFactory());

export const useReactionFactory = (): ReactionRendererFactory => useContext(ReactionFactoryContext);

/** The REACTION_* startup config. */
export const useReactionConfig = (): ReactionConfig => useReactionFactory().config;

/** Tests and the bench page provide their own renderer; everyone else gets the page's one (lib/reaction-anim/page-wiring.ts). */
export const ReactionRendererContext = createContext<ReactionRenderer | null>(null);

export function useReactionRenderer(): ReactionRenderer {
  const factory = useReactionFactory();
  const probe = usePageProbe();
  return useContext(ReactionRendererContext) ?? pageRenderer(factory, probe?.observer());
}
