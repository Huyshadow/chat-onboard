import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConversationTitle } from '@renderer/features/chat/ports/desktop-chat';
import type { DirectoryPort } from '@renderer/features/chat/application/directory/directory-port';

/** What to call each conversation, from the account service. They are not in the chat process's own list: it knows a
 * conversation from its messages, and a new one has none. A failed load keeps the last answer, so a row never goes back
 * to its number because the network blinked. Returns the titles and a reload. */
export function useConversationTitles(directory: DirectoryPort, identity: string, online: boolean): [ConversationTitle[], () => void] {
  const [titles, setTitles] = useState<ConversationTitle[]>([]);
  const [epoch, setEpoch] = useState(0);
  const reload = useCallback(() => setEpoch((n) => n + 1), []);

  useEffect(() => {
    let alive = true;
    void directory.conversations().then((res) => {
      if (alive && res.ok) setTitles(res.data.items);
    });
    return () => {
      alive = false;
    };
  }, [directory, identity, epoch]);

  // Coming (back) online reloads: the first load may have failed with the network, and a conversation someone made
  // for us meanwhile only shows up here. Mounting already online is covered by the first load.
  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current) reload();
    wasOnline.current = online;
  }, [online, reload]);

  return [titles, reload];
}
