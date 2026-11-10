import { memo, useEffect, useMemo, useState } from 'react';
import type { Conversation, ConversationTitle } from '@shared/ipc/channels/chat';
import type { DesktopRendererAccess } from '@renderer/features/chat/adapters/desktop/desktop-chat-access';
import { trailing } from '@renderer/lib/trailing';
import type { ChatCachePort } from '@renderer/features/chat/application/chat-access';
import { ConversationView } from './ConversationView';
import { avatarInitial, hueOf, listTime } from '../utils/model';
import { useConversationTitles } from '../hooks/useConversationTitles';
import { useDesktopOnline } from '../hooks/useDesktopOnline';
import { NewConversationDialog } from './NewConversationDialog';
import type { SearchHit } from '@renderer/features/chat/adapters/search/search-core';
import { LoadingState } from './LoadingState';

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
}

export const ChatBody = memo(function ChatBody({ access, identity, cache, visible, sendBlockedBy }: ChatBodyProps) {
  const conversations = useConversations(access, identity);
  const [selected, setSelected] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const hits = useMessageSearch(access, identity, query);
  const [titles, reloadTitles] = useConversationTitles(access.directory, identity, useDesktopOnline(access));
  const [creating, setCreating] = useState(false);

  const titleOf = useMemo(() => new Map<number, ConversationTitle>(titles.map((t) => [t.convId, t])), [titles]);
  // A conversation the chat process has not heard a message of yet (a new one) is listed from the account service.
  const rows = useMemo<Conversation[] | null>(() => {
    const known = new Set(conversations?.map((c) => c.convId));
    const fresh = titles.filter((t) => !known.has(t.convId)).map((t): Conversation => ({ convId: t.convId, lastSeq: 0, readSeq: 0, unread: 0, preview: null, lastTs: null }));
    return conversations === null && fresh.length === 0 ? null : [...fresh, ...(conversations ?? [])];
  }, [conversations, titles]);
  const directChats = useMemo(() => new Map(titles.flatMap((t) => (t.kind === 'direct' && t.peer ? [[t.peer, t.convId] as const] : []))), [titles]);
  const open = selected === null ? undefined : titleOf.get(selected);

  return (
    <div className="chat-layout" data-pane={selected === null ? 'list' : 'thread'}>
      <nav aria-label="Conversations">
        <div className="chat-nav-head">
          <h2 className="chat-nav-title">Messages</h2>
          <button type="button" className="chat-new" aria-label="New chat" title="New chat" aria-haspopup="dialog" aria-expanded={creating} onClick={() => setCreating(true)}>
            <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10.5 4H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V9.5" />
              <path d="M13.6 3.6a1.4 1.4 0 0 1 2 2L9.5 11.7 7 12.4l.7-2.5z" />
            </svg>
          </button>
        </div>
        <label className="chat-search">
          <svg aria-hidden="true" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
            <circle cx="9" cy="9" r="5.5" />
            <path d="m13.5 13.5 3 3" />
          </svg>
          <input type="search" aria-label="Search messages" placeholder="Search messages" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        {hits ? (
          <ul className="chat-hits">
            {hits.length === 0 && <li>No cached message matches.</li>}
            {hits.map((h) => (
              <li key={`${h.convId}:${h.seq}`}>
                <button type="button" onClick={() => setSelected(h.convId)}>
                  <span className="chat-meta">
                    #{h.convId} · {h.sender}
                  </span>
                  <span>{h.body.slice(0, 120)}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <ul className="chat-convs">
            {rows === null && <li><LoadingState label="Loading conversations…" rows={3} /></li>}
            {rows?.length === 0 && <li>No conversations yet.</li>}
            {rows?.map((c) => (
              <li key={c.convId} data-hue={hueOf(c.convId)} data-unread={c.unread > 0} data-kind={titleOf.get(c.convId)?.kind ?? 'group'}>
                <button type="button" aria-current={selected === c.convId ? 'true' : undefined} onClick={() => setSelected(c.convId)}>
                  <span className="chat-avatar" aria-hidden="true">{titleOf.get(c.convId)?.title ? avatarInitial(titleOf.get(c.convId)!.title!) : c.convId}</span>
                  <span className="chat-conv-title">{titleOf.get(c.convId)?.title ?? `Conversation ${c.convId}`}</span>
                  <span className="chat-conv-time" aria-hidden="true">{listTime(c.lastTs)}</span>
                  {c.preview && <span className="chat-meta chat-conv-preview">{c.preview}</span>}
                  {c.unread > 0 && <span className="chat-unread">{c.unread}</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </nav>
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
        <ConversationView key={`${identity}:${selected}`} access={access} identity={identity} convId={selected} cache={cache} visible={visible} sendBlockedBy={sendBlockedBy} title={open?.title ?? null} kind={open?.kind ?? null} memberCount={open?.memberCount ?? null} onBack={() => setSelected(null)} />
      )}
      {creating && (
        <NewConversationDialog
          directory={access.directory}
          directChats={directChats}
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
