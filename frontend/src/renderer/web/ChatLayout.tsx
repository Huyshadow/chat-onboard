import { useEffect, useMemo, useState } from 'react';
import type { BrowserChatView } from '../features/chat/application/browser-chat';
import type { PageReacts } from '../features/chat/application/page-reacts';
import type { DirectoryPort } from '../features/chat/application/directory-port';
import { ConversationRail } from '../features/chat/presentation/components/ConversationRail';
import { NewConversationDialog } from '../features/chat/presentation/components/NewConversationDialog';
import { useDirectoryConversations } from '../features/chat/presentation/hooks/useDirectoryConversations';
import { totalUnread } from '../features/chat/presentation/utils/rail-rows';
import { searchLoaded } from '../features/chat/presentation/utils/loaded-search';
import { BrowserThread, type ThreadControls } from './BrowserThread';

interface ChatLayoutProps {
  user: string;
  chat: Pick<BrowserChatView, 'snapshot' | 'loaded' | 'selected' | 'busy' | 'progress'> & Partial<Pick<BrowserChatView, 'hasOlder'>>;
  select(convId: number | undefined): void;
  setDirectoryIds(ids: ReadonlySet<number>): void;
  directory: DirectoryPort;
  controls: ThreadControls;
  /** Marks the open conversation read; absent where nothing keeps read state. */
  markRead?(convId: number): void;
  /** The tab is visible again: catch up with the server (getDifference). */
  front?(): void;
  /** "Load older" for the open chat (G7). */
  loadOlder?(beforeShow: () => void): Promise<void>;
  /** v1/4: the page's reaction lane. */
  reacts?: PageReacts;
}

export function ChatLayout({ user, chat, select, setDirectoryIds, directory, controls, markRead, front, loadOlder, reacts }: ChatLayoutProps) {
  const { snapshot, loaded, selected, busy, progress } = chat;
  const { titles, rows, directChats, presence, noteCreated } = useDirectoryConversations({
    directory, user, snapshot, loaded, setDirectoryIds,
  });
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState('');
  // C3 → C4 (spec 6.6): a tapped reaction notification shows its chat.
  useEffect(() => reacts?.subscribeOpen((convId) => select(convId)), [reacts, select]);

  // The search covers the messages this page holds, not all history, and says so when nothing matches.
  const hits = useMemo(() => (query.trim() === '' ? null : searchLoaded(loaded, query)), [loaded, query]);
  const open = selected === undefined ? undefined : titles.find((t) => t.convId === selected);
  const title = open?.title ?? null;

  // Like the desktop: the open conversation is read while the person can see it. A count that grows while it is open
  // (a new message) is read again; one that grew while the tab was hidden is read once the tab shows.
  const openUnread = rows?.find((r) => r.convId === selected)?.unread ?? 0;
  useEffect(() => {
    if (selected === undefined || openUnread === 0 || !markRead) return;
    const read = () => { if (document.visibilityState === 'visible') markRead(selected); };
    read();
    document.addEventListener('visibilitychange', read);
    return () => document.removeEventListener('visibilitychange', read);
  }, [selected, openUnread, markRead]);

  // Spec §6.3: the app back in front is a getDifference trigger, like window focus on the desktop.
  useEffect(() => {
    if (!front) return;
    const visible = () => { if (document.visibilityState === 'visible') front(); };
    document.addEventListener('visibilitychange', visible);
    return () => document.removeEventListener('visibilitychange', visible);
  }, [front]);

  return (
    <div className="chat-layout" data-pane={selected === undefined ? 'list' : 'thread'}>
      <ConversationRail
        rows={rows}
        selected={selected ?? null}
        onSelect={select}
        onNew={() => setCreating(true)}
        creating={creating}
        presence={presence}
        search={{ query, onQuery: setQuery, hits, emptyText: 'No loaded message matches.' }}
      />
      {selected === undefined ? (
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
        <BrowserThread key={selected} snapshot={snapshot} selected={selected} busy={busy} progress={progress} controls={controls} onBack={() => select(undefined)} backUnread={totalUnread(rows, selected)} reactUnread={rows?.find((r) => r.convId === selected)?.reactUnread ?? 0}
          older={loadOlder && { has: chat.hasOlder === true, load: loadOlder }} reacts={reacts}
          conversation={{ title, kind: open?.kind ?? null, memberCount: open?.memberCount ?? null, presence: open?.peer ? presence.get(open.peer) : undefined }} />
      )}
      {creating && (
        <NewConversationDialog
          directory={directory}
          directChats={directChats}
          presence={presence}
          onClose={() => setCreating(false)}
          onOpen={(convId) => {
            noteCreated(convId);
            setCreating(false);
            select(convId);
          }}
        />
      )}
    </div>
  );
}
