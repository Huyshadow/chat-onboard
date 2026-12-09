import { useEffect, useReducer } from 'react';
import type { PageReacts } from '@renderer/features/chat/application/reactions/page-reacts';

/**
 * A number that changes whenever a message of this chat draws its reactions differently (a tap of mine, an ACK, a saved
 * set, a restart's "sending…"): the thread recomputes its rows' `reacts` from the Page's lane when it does. Conversation 0
 * is "everything" (signed out).
 */
export function useReactEpoch(reacts: PageReacts | undefined, convId: number): number {
  const [epoch, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => reacts?.subscribe((changed) => { if (changed === convId || changed === 0) bump(); }), [reacts, convId]);
  return epoch;
}
