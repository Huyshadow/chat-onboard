import { memo, useEffect, useMemo, useState } from 'react';
import type { ChatStatus, ConversationTitle } from '@renderer/features/chat/ports/desktop-chat';
import type { DesktopRendererAccess } from '@renderer/features/chat/ports/desktop-access';
import { ConversationView } from '../thread/ConversationView';
import { mergeRows, totalUnread } from '../conversations/rail-rows';
import { useConversations } from '../conversations/useConversations';
import { useMessageSearch } from '../conversations/useMessageSearch';
import { useConversationTitles } from '../conversations/useConversationTitles';
import { useDesktopOnline } from './state/useDesktopOnline';
import { useOpenConvObserve } from './state/useOpenConvObserve';
import { usePresence } from '../conversations/usePresence';
import { NewConversationDialog } from '../conversations/NewConversationDialog';
import { ConversationRail } from '../conversations/ConversationRail';
import { useFirstCatchUp } from '../conversations/useFirstCatchUp';
import { FrameCatalogue } from '../reactions/components/ReactIcon';
import { useReactLibrary } from '../reactions/useReactLibrary';

export interface ChatBodyProps {
  access: DesktopRendererAccess;
  identity: string;
  visible: boolean;
  sendBlockedBy?: string | undefined;
  /** The chat process's state: each open chat says "Waiting for network" and the like from it. */
  connection?: ChatStatus['state'] | undefined;
  /** Told the unread total of the list whenever it changes, for the rail's Messages indicator. */
  onUnreadChange?(unread: number): void;
}

export const ChatBody = memo(function ChatBody({ access, identity, visible, sendBlockedBy, connection, onUnreadChange }: ChatBodyProps) {
  const conversations = useConversations(access, identity);
  const [selected, setSelected] = useState<number | null>(null);
  useOpenConvObserve(selected);
  const [query, setQuery] = useState('');
  const hits = useMessageSearch(access, query);
  const online = useDesktopOnline(access);
  // The conversations the chat process knows from their messages: one the titles lack (someone else started it) reloads them.
  const seen = useMemo(() => conversations?.map((c) => c.convId) ?? [], [conversations]);
  const [titles, reloadTitles] = useConversationTitles(access.directory, identity, online, seen);
  const [creating, setCreating] = useState(false);

  const titleOf = useMemo(() => new Map<number, ConversationTitle>(titles.map((t) => [t.convId, t])), [titles]);
  // A conversation the chat process has not heard a message of yet (a new one) is listed from the account service.
  const rows = useMemo(
    () => mergeRows(conversations?.map((c) => ({ convId: c.convId, preview: c.preview, lastTs: c.lastTs, unread: c.unread, ...(c.lastReact && { lastReact: c.lastReact }) })) ?? null, titles),
    [conversations, titles],
  );
  const unread = totalUnread(rows);
  useEffect(() => onUnreadChange?.(unread), [unread, onUnreadChange]);
  const directChats = useMemo(() => new Map(titles.flatMap((t) => (t.kind === 'direct' && t.peer ? [[t.peer, t.convId] as const] : []))), [titles]);
  const open = selected === null ? undefined : titleOf.get(selected);
  // One poll for the list and the open thread: the people of the direct chats.
  const peers = useMemo(() => [...new Set(directChats.keys())], [directChats]);
  const presence = usePresence(access.directory, identity, peers, online);
  // The list waits for the first getDifference, so it never shows a stale list that reorders a moment later.
  const caughtUp = useFirstCatchUp(connection);
  const reactLibrary = useReactLibrary(access);

  return (
    <div className="chat-layout" data-pane={selected === null ? 'list' : 'thread'}>
      <FrameCatalogue.Provider value={reactLibrary?.catalogue}>
      <ConversationRail
        rows={caughtUp ? rows : null}
        selected={selected}
        onSelect={setSelected}
        onNew={() => setCreating(true)}
        creating={creating}
        presence={presence}
        search={{ query, onQuery: setQuery, hits, emptyText: 'No message matches.' }}
      />
      </FrameCatalogue.Provider>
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
        <ConversationView key={`${identity}:${selected}`} access={access} identity={identity} reactLibrary={reactLibrary} convId={selected} visible={visible} sendBlockedBy={sendBlockedBy} connection={connection} title={open?.title ?? null} kind={open?.kind ?? null} memberCount={open?.memberCount ?? null} members={open?.members} presence={open?.peer ? presence.get(open.peer) : undefined} onBack={() => setSelected(null)} backUnread={totalUnread(rows, selected)} />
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
