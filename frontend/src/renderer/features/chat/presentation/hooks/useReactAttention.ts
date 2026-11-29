import { useEffect } from 'react';
import type { PageReacts } from '@renderer/features/chat/application/page-reacts';

/**
 * The receiver's page-level edges (spec 6.6): this chat is shown (C2/C3 → C4 "open chat": pills that were in view while the
 * window was away count now), and the window came back (focus, visible). A pill in view with the window active is seen by the
 * pill itself (`usePillSeen`); this only releases what was deferred.
 */
export function useReactAttention(reacts: PageReacts | undefined, convId: number): void {
  useEffect(() => {
    if (!reacts) return;
    reacts.attention.openChat(convId);
    const activate = () => reacts.attention.activate();
    window.addEventListener('focus', activate);
    document.addEventListener('visibilitychange', activate);
    return () => {
      reacts.attention.leaveChat(convId);
      window.removeEventListener('focus', activate);
      document.removeEventListener('visibilitychange', activate);
    };
  }, [reacts, convId]);
}
