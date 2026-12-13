import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConversationTitle } from '@renderer/features/chat/ports/desktop-chat';
import type { DirectoryPort } from '@renderer/features/chat/application/directory/directory-port';

/** What to call each conversation, from the account service. They are not in the chat process's own list: it knows a
 * conversation from its messages, and a new one has none. A failed load keeps the last answer, so a row never goes back
 * to its number because the network blinked. `seen` are the conversations the chat process knows from their messages:
 * one the list does not name yet (a chat someone else started, learned from its first message) reloads the list, once
 * per conversation, so a chat the service never lists cannot loop. Returns the titles and a reload. */
export function useConversationTitles(directory: DirectoryPort, identity: string, online: boolean, seen: readonly number[] = []): [ConversationTitle[], () => void] {
  const [titles, setTitles] = useState<ConversationTitle[]>([]);
  // Until the first answer, every conversation looks unknown: nothing is asked for before it.
  const [answered, setAnswered] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const reload = useCallback(() => setEpoch((n) => n + 1), []);

  useEffect(() => {
    let alive = true;
    void directory.conversations().then((res) => {
      if (!alive) return;
      if (res.ok) setTitles(res.data.items);
      setAnswered(true);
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

  // Conversations already reloaded for, per signed-in user.
  const asked = useRef(new Set<number>());
  useEffect(() => {
    asked.current = new Set();
  }, [identity]);
  useEffect(() => {
    if (!online || !answered) return;
    const listed = new Set(titles.map((t) => t.convId));
    const unknown = seen.filter((id) => !listed.has(id) && !asked.current.has(id));
    if (unknown.length === 0) return;
    for (const id of unknown) asked.current.add(id);
    reload();
  }, [seen, titles, answered, online, reload]);

  return [titles, reload];
}
