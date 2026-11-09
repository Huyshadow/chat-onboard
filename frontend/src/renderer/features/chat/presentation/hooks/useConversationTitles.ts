import { useCallback, useEffect, useState } from 'react';
import type { ConversationTitle } from '@shared/ipc/channels/chat';
import type { DesktopRendererAccess } from '@renderer/features/chat/adapters/desktop/desktop-chat-access';

/** What to call each conversation, from the account service. They are not in the chat process's own list: it knows a
 * conversation from its messages, and a new one has none. A failed load keeps the last answer, so a row never goes back
 * to its number because the network blinked. Returns the titles and a reload. */
export function useConversationTitles(access: Pick<DesktopRendererAccess, 'chat'>, identity: string): [ConversationTitle[], () => void] {
  const [titles, setTitles] = useState<ConversationTitle[]>([]);
  const [epoch, setEpoch] = useState(0);
  const reload = useCallback(() => setEpoch((n) => n + 1), []);

  useEffect(() => {
    let alive = true;
    void access.chat.conversationTitles().then((res) => {
      if (alive && res.ok) setTitles(res.data.items);
    });
    return () => {
      alive = false;
    };
  }, [access, identity, epoch]);

  // Coming (back) online reloads: the first load may have failed with the network, and a conversation someone made
  // for us meanwhile only shows up here.
  useEffect(() => {
    let wasOnline = false;
    return access.chat.onStatus((status) => {
      const online = status.state === 'online';
      if (online && !wasOnline) reload();
      wasOnline = online;
    });
  }, [access, reload]);

  return [titles, reload];
}
