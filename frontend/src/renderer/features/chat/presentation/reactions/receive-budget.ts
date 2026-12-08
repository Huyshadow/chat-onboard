import { createContext, useContext } from 'react';
import type { ReceiveBudget } from '@renderer/lib/reaction-anim/core/receive-budget';
import { pageReceiveBudget } from '@renderer/lib/reaction-anim/page-wiring';
import { useReactionFactory } from './renderer-context';

/** Tests provide their own budget; everyone else gets the page's one (lib/reaction-anim/page-wiring.ts). */
export const ReceiveBudgetContext = createContext<ReceiveBudget | null>(null);

export function useReceiveBudget(): ReceiveBudget {
  const factory = useReactionFactory();
  return useContext(ReceiveBudgetContext) ?? pageReceiveBudget(factory);
}
