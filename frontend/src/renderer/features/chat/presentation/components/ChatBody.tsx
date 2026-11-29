import { memo, useEffect, useMemo, useState } from 'react';
import type { ChatStatus, Conversation, ConversationTitle } from '@shared/ipc/channels/chat';
import type { DesktopRendererAccess } from '@renderer/features/chat/adapters/desktop/desktop-chat-access';
import { trailing } from '@renderer/lib/trailing';
import type { ChatCachePort } from '@renderer/features/chat/application/chat-access';
import { ConversationView } from './ConversationView';
import { mergeRows, totalUnread } from '../utils/rail-rows';
import { useConversationTitles } from '../hooks/useConversationTitles';
import { useDesktopOnline } from '../hooks/useDesktopOnline';
import { usePresence } from '../hooks/usePresence';
import { NewConversationDialog } from './NewConversationDialog';
import type { SearchHit } from '@renderer/features/chat/adapters/search/search-core';
import { ConversationRail } from './ConversationRail';

function useConversations(access: DesktopRendererAccess, identity: string): Conversation[] | null {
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

function useMessageSearch(access: DesktopRendererAccess, identity: string, query: string): SearchHit[] | null {
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const search = useMemo(() => access.search.create(), [access]);

  useEffect(() => () => search.dispose(), [search]);

  useEffect(() => {
    if (query.trim() === '') {
      setHits(null);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      void search.search(identity, query).then((result) => {
        if (alive && result) setHits(result);
      });
    }, 150);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [query, identity, search]);
  return hits;
}

export interface ChatBodyProps {
  access: DesktopRendererAccess;
  identity: string;
  cache: ChatCachePort | null;
  visible: boolean;
  sendBlockedBy?: string | undefined;
  /** The chat process's state: each open chat says "Waiting for network" and the like from it. */
  connection?: ChatStatus['state'] | undefined;
  /** Told the unread total of the list whenever it changes, for the rail's Messages indicator. */
  onUnreadChange?(unread: number): void;
}

export const ChatBody = memo(function ChatBody({ access, identity, cache, visible, sendBlockedBy, connection, onUnreadChange }: ChatBodyProps) {
  const conversations = useConversations(access, identity);
  const [selected, setSelected] = useState<number | null>(null);
  // C3 → C4 (spec 6.6): a tapped reaction notification shows its chat.
  useEffect(() => access.reacts.subscribeOpen((convId) => setSelected(convId)), [access.reacts]);
  const [query, setQuery] = useState('');
  const hits = useMessageSearch(access, identity, query);
  const online = useDesktopOnline(access);
  const [titles, reloadTitles] = useConversationTitles(access.directory, identity, online);
  const [creating, setCreating] = useState(false);

  const titleOf = useMemo(() => new Map<number, ConversationTitle>(titles.map((t) => [t.convId, t])), [titles]);
  // A conversation the chat process has not heard a message of yet (a new one) is listed from the account service.
  const rows = useMemo(
    () => mergeRows(conversations?.map((c) => ({ convId: c.convId, preview: c.preview, lastTs: c.lastTs, unread: c.unread, ...(c.reactUnread && { reactUnread: c.reactUnread }) })) ?? null, titles),
    [conversations, titles],
  );
  const unread = totalUnread(rows);
  useEffect(() => onUnreadChange?.(unread), [unread, onUnreadChange]);
  const directChats = useMemo(() => new Map(titles.flatMap((t) => (t.kind === 'direct' && t.peer ? [[t.peer, t.convId] as const] : []))), [titles]);
  const open = selected === null ? undefined : titleOf.get(selected);
  // One poll for the list and the open thread: the people of the direct chats.
  const peers = useMemo(() => [...new Set(directChats.keys())], [directChats]);
  const presence = usePresence(access.directory, identity, peers, online);

  return (
    <div className="chat-layout" data-pane={selected === null ? 'list' : 'thread'}>
      <ConversationRail
        rows={rows}
        selected={selected}
        onSelect={setSelected}
        onNew={() => setCreating(true)}
        creating={creating}
        presence={presence}
        search={{ query, onQuery: setQuery, hits, emptyText: 'No cached message matches.' }}
      />
      {selected === null ? (
        <div className="chat-pick">
          <div className="empty">
            <span className="chat-pick-mark" aria-hidden="true">
              <svg viewBox="0 0 20 20" width="32" height="32" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
                <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h7A2.5 2.5 0 0 1 16 5.5v5a2.5 2.5 0 0 1-2.5 2.5H9l-3.5 3v-3A2.5 2.5 0 0 1 4 10.5z" />
              </svg>
            </span>
            <h2>Start a conversation</h2>
            <p>Pick a conversation to start.</p>
          </div>
        </div>
      ) : (
        <ConversationView key={`${identity}:${selected}`} access={access} identity={identity} convId={selected} cache={cache} visible={visible} sendBlockedBy={sendBlockedBy} connection={connection} title={open?.title ?? null} kind={open?.kind ?? null} memberCount={open?.memberCount ?? null} presence={open?.peer ? presence.get(open.peer) : undefined} onBack={() => setSelected(null)} backUnread={totalUnread(rows, selected)} reactUnread={rows?.find((r) => r.convId === selected)?.reactUnread ?? 0} />
      )}
      {creating && (
        <NewConversationDialog
          directory={access.directory}
          directChats={directChats}
          presence={presence}
          onClose={() => setCreating(false)}
          onOpen={(convId) => {
            reloadTitles();
            setCreating(false);
            setSelected(convId);
          }}
        />
      )}
    </div>
  );
});
