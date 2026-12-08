import { render, type RenderResult } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import { ReactionRendererFactory } from '../../../src/renderer/features/chat/adapters/reaction-anim/renderer-factory';
import { ReactionFactoryContext } from '../../../src/renderer/features/chat/presentation/reactions/renderer-context';
import { DEFAULT_REACTION_CONFIG, type ReactionConfig } from '../../../src/shared/reaction-config';

// The page entry hands the components one factory made with the startup config; a component test does the same here.
// setReactionConfig() picks the config of every render (and rerender) after it, as a restart with another frontend/.env would.

let factory = new ReactionRendererFactory();

export function setReactionConfig(config: ReactionConfig = DEFAULT_REACTION_CONFIG): void {
  factory = new ReactionRendererFactory(config);
}

function Reactions({ children }: { children: ReactNode }) {
  return <ReactionFactoryContext.Provider value={factory}>{children}</ReactionFactoryContext.Provider>;
}

/** render() inside the test's reaction factory. */
export const renderWithReactions = (ui: ReactElement): RenderResult => render(ui, { wrapper: Reactions });
