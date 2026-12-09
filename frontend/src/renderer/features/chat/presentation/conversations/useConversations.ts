import { useEffect, useState } from 'react';
import type { Conversation } from '@renderer/features/chat/ports/desktop-chat';
import type { DesktopRendererAccess } from '@renderer/features/chat/ports/desktop-access';
import { trailing } from '@renderer/lib/trailing';

/** The conversation list of the chat process, kept current from its change and status events. */
export function useConversations(access: DesktopRendererAccess, identity: string): Conversation[] | null {
  const [conversations, setConversations] = useState<Conversation[] | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () =>
      void access.chat.conversations().then((res) => {
        if (alive && res.ok) setConversations(res.data.items);
      });
    // A catch-up sends one change per conversation and per message; the list only needs the last state.
    const refresh = trailing(load, 50);
    // Subscribe, then load: a change in between still triggers a reload.
    const off = access.chat.onChanged(() => refresh());
    // Coming (back) online also reloads: a reconnect announces only conversations that moved, so a first load
    // that failed (a worker still opening its store, or restarting) would otherwise never be retried.
    let wasOnline = false;
    const offStatus = access.chat.onStatus((status) => {
      const online = status.state === 'online';
      if (online && !wasOnline) refresh();
      wasOnline = online;
    });
    load();
    return () => {
      alive = false;
      refresh.cancel();
      off();
      offStatus();
    };
  }, [access, identity]);
  return conversations;
}
