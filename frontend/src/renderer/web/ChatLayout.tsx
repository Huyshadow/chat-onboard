import { useEffect, useMemo, useState } from 'react';
import type { BrowserChatView } from '../features/chat/application/access/browser-chat';
import type { PageReacts } from '../features/chat/application/reactions/page-reacts';
import type { DirectoryPort } from '../features/chat/application/directory/directory-port';
import { ConversationRail } from '../features/chat/presentation/conversations/ConversationRail';
import { NewConversationDialog } from '../features/chat/presentation/conversations/NewConversationDialog';
import { useDirectoryConversations } from '../features/chat/presentation/conversations/useDirectoryConversations';
import { totalUnread } from '../features/chat/presentation/conversations/rail-rows';
import { useOpenConvObserve } from '../features/chat/presentation/shell/state/useOpenConvObserve';
import { searchLoaded } from '../features/chat/presentation/conversations/loaded-search';
import { useFirstCatchUp } from '../features/chat/presentation/conversations/useFirstCatchUp';
import { FrameCatalogue } from '../features/chat/presentation/reactions/components/ReactIcon';
import { BrowserThread, type ThreadControls } from './thread/BrowserThread';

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
  useOpenConvObserve(selected);
  const { titles, rows, directChats, presence, noteCreated } = useDirectoryConversations({
    directory, user, snapshot, loaded, setDirectoryIds,
  });
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState('');
  // The search covers the messages this page holds, not all history, and says so when nothing matches.
  const hits = useMemo(() => (query.trim() === '' ? null : searchLoaded(loaded, query)), [loaded, query]);
  const open = selected === undefined ? undefined : titles.find((t) => t.convId === selected);
  const title = open?.title ?? null;
  // The list waits for the first getDifference, so it never shows a stale list that reorders a moment later.
  const caughtUp = useFirstCatchUp(snapshot.state);

  // Like the desktop: the open conversation is read while the person can see it. A count that grows while it is open
  // (a new message) is read again; one that grew while the tab was hidden is read once the tab shows. A new newest
  // message reads again too: messages landing right after a READ can leave the count where it was (2 read, 2 new).
  const openRow = rows?.find((r) => r.convId === selected);
  const openUnread = openRow?.unread ?? 0;
  const openLastTs = openRow?.lastTs ?? null;
  useEffect(() => {
    if (selected === undefined || openUnread === 0 || !markRead) return;
    const read = () => { if (document.visibilityState === 'visible') markRead(selected); };
    read();
    document.addEventListener('visibilitychange', read);
    return () => document.removeEventListener('visibilitychange', read);
  }, [selected, openUnread, openLastTs, markRead]);

  // Spec §6.3: the app back in front is a getDifference trigger, like window focus on the desktop.
  useEffect(() => {
    if (!front) return;
    const visible = () => { if (document.visibilityState === 'visible') front(); };
    document.addEventListener('visibilitychange', visible);
    return () => document.removeEventListener('visibilitychange', visible);
  }, [front]);

  return (
    <div className="chat-layout" data-pane={selected === undefined ? 'list' : 'thread'}>
      <FrameCatalogue.Provider value={snapshot.reacts}>
      <ConversationRail
        rows={caughtUp ? rows : null}
        selected={selected ?? null}
        onSelect={select}
        onNew={() => setCreating(true)}
        creating={creating}
        presence={presence}
        search={{ query, onQuery: setQuery, hits, emptyText: 'No loaded message matches.' }}
      />
      </FrameCatalogue.Provider>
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
        <BrowserThread key={selected} snapshot={snapshot} selected={selected} busy={busy} progress={progress} controls={controls} onBack={() => select(undefined)} backUnread={totalUnread(rows, selected)}
          older={loadOlder && { has: chat.hasOlder === true, load: loadOlder }} reacts={reacts}
          conversation={{ title, kind: open?.kind ?? null, memberCount: open?.memberCount ?? null, ...(open && { members: open.members }), presence: open?.peer ? presence.get(open.peer) : undefined }} />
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
