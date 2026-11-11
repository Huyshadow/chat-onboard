import { useMemo, useState } from 'react';
import type { BrowserChatView } from '../features/chat/application/browser-chat';
import type { DirectoryPort } from '../features/chat/application/directory-port';
import { ConversationRail } from '../features/chat/presentation/components/ConversationRail';
import { NewConversationDialog } from '../features/chat/presentation/components/NewConversationDialog';
import { useDirectoryConversations } from '../features/chat/presentation/hooks/useDirectoryConversations';
import { searchLoaded } from '../features/chat/presentation/utils/loaded-search';
import { BrowserThread, type ThreadControls } from './BrowserThread';

interface ChatLayoutProps {
  user: string;
  chat: Pick<BrowserChatView, 'snapshot' | 'loaded' | 'selected' | 'busy'>;
  select(convId: number | undefined): void;
  setDirectoryIds(ids: ReadonlySet<number>): void;
  directory: DirectoryPort;
  controls: ThreadControls;
}

export function ChatLayout({ user, chat, select, setDirectoryIds, directory, controls }: ChatLayoutProps) {
  const { snapshot, loaded, selected, busy } = chat;
  const { titles, rows, directChats, presence, noteCreated } = useDirectoryConversations({
    directory, user, snapshot, loaded, setDirectoryIds,
  });
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState('');

  // The search covers the messages this page holds, not all history, and says so when nothing matches.
  const hits = useMemo(() => (query.trim() === '' ? null : searchLoaded(loaded, query)), [loaded, query]);
  const open = selected === undefined ? undefined : titles.find((t) => t.convId === selected);
  const title = open?.title ?? null;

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
        footer={(
          <details className="chat-session-note">
            <summary>About browser sessions</summary>
            <p>Browser sessions are temporary. Unsent messages are lost on sign-out, 30 minutes of inactivity, or bridge shutdown.</p>
          </details>
        )}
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
        <BrowserThread snapshot={snapshot} selected={selected} busy={busy} controls={controls} onBack={() => select(undefined)}
          conversation={{ title, kind: open?.kind ?? null, memberCount: open?.memberCount ?? null, presence: open?.peer ? presence.get(open.peer) : undefined }} />
      )}
      {creating && (
        <NewConversationDialog
          directory={directory}
          directChats={directChats}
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
