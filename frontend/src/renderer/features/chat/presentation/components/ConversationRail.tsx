import { useState, type ReactNode } from 'react';
import { avatarInitial, hueOf, listTime } from '../utils/model';
import { filterRows, unreadText, type RailHit, type RailRow, type RailTab } from '../utils/rail-rows';
import { LoadingState } from './LoadingState';
import { ReactIcon } from './ReactIcon';

export type { RailHit };

export interface RailSearch {
  query: string;
  onQuery(query: string): void;
  /** Null shows the conversations; an array (even an empty one) replaces them with the hits. */
  hits: RailHit[] | null;
  emptyText: string;
}

export interface ConversationRailProps {
  rows: RailRow[] | null;
  selected: number | null;
  onSelect(convId: number): void;
  onNew(): void;
  /** The New chat dialog is open. */
  creating: boolean;
  /** Null where the platform has no message search: the box is not drawn. */
  search: RailSearch | null;
  /** Who is online, by account name; a direct row shows a dot once its person has an answer. Omitted where a platform has none. */
  presence?: ReadonlyMap<string, boolean>;
}

const TABS: { id: RailTab; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'unread', label: 'Unread' },
  { id: 'groups', label: 'Groups' },
];

/** What an empty list says, per tab: an icon, a title and a hint. All also offers Start a chat. */
const EMPTY: Record<RailTab, { title: string; hint: string; icon: ReactNode }> = {
  all: {
    title: 'No conversations yet',
    hint: 'Find a friend by name or account and say hi.',
    icon: <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-4.8A8 8 0 1 1 21 12zM8.5 12h.01M12 12h.01M15.5 12h.01" />,
  },
  unread: {
    title: 'No unread conversations',
    hint: 'You are all caught up.',
    icon: <><circle cx="12" cy="12" r="9" /><path d="m8 12.5 2.7 2.7L16 9.8" /></>,
  },
  groups: {
    title: 'No groups yet',
    hint: 'Start a chat with two or more people to make a group.',
    icon: <><circle cx="9" cy="8.5" r="3.2" /><path d="M3.5 19a5.5 5.5 0 0 1 11 0M15.5 5.6a3.2 3.2 0 0 1 0 5.8M17.5 14a5.5 5.5 0 0 1 3 5" /></>,
  },
};

function EmptyList({ tab, onNew }: { tab: RailTab; onNew?: () => void }) {
  const { title, hint, icon } = EMPTY[tab];
  return (
    <li className="chat-empty" data-tab={tab}>
      <span className="chat-empty-icon">
        <svg aria-hidden="true" viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">{icon}</svg>
      </span>
      <p className="chat-empty-title">{title}</p>
      <p className="chat-empty-hint">{hint}</p>
      {onNew && (
        <button type="button" className="chat-empty-action" onClick={onNew}>
          <svg aria-hidden="true" viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M10 4v12M4 10h12" />
          </svg>
          Start a chat
        </button>
      )}
    </li>
  );
}

/** A reaction on my message newer than the last message: the row says who reacted in the preview's place. It never moves the row. */
const reactIsNewer = (c: RailRow) => c.lastReact !== undefined && c.lastReact.at > (c.lastTs ?? 0);
/** The row's time: the newer of the last message and the newest reaction on my messages. */
const latestTime = (c: RailRow) => (c.lastReact ? Math.max(c.lastTs ?? 0, c.lastReact.at) : c.lastTs);

/** The conversation list both apps draw: a search box with New chat, the All / Unread / Groups tabs, then the rows or the search hits. */
export function ConversationRail({ rows, selected, onSelect, onNew, creating, search, presence }: ConversationRailProps) {
  const [tab, setTab] = useState<RailTab>('all');
  const shown = rows === null ? null : filterRows(rows, tab);
  return (
    <nav aria-label="Conversations">
      <div className="chat-nav-head">
        {search && (
          <label className="chat-search">
            <svg aria-hidden="true" viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
              <circle cx="9" cy="9" r="5.5" />
              <path d="m13.5 13.5 3 3" />
            </svg>
            <input type="search" aria-label="Search messages" placeholder="Search messages" value={search.query} onChange={(e) => search.onQuery(e.target.value)} />
          </label>
        )}
        <button type="button" className="chat-new" aria-label="New chat" title="New chat" aria-haspopup="dialog" aria-expanded={creating} onClick={onNew}>
          <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <path d="M10.5 4H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V9.5" />
            <path d="M13.6 3.6a1.4 1.4 0 0 1 2 2L9.5 11.7 7 12.4l.7-2.5z" />
          </svg>
        </button>
      </div>
      <div className="chat-tabs" role="tablist" aria-label="Filter conversations">
        {TABS.map((t) => (
          <button key={t.id} type="button" role="tab" className="chat-tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      {search?.hits ? (
        <ul className="chat-hits">
          {search.hits.length === 0 && <li className="chat-empty">{search.emptyText}</li>}
          {search.hits.map((h) => (
            <li key={`${h.convId}:${h.seq}`}>
              <button type="button" onClick={() => onSelect(h.convId)}>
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
          {rows?.length === 0 && <EmptyList tab="all" onNew={onNew} />}
          {rows !== null && rows.length > 0 && shown?.length === 0 && tab !== 'all' && <EmptyList tab={tab} />}
          {shown?.map((c) => (
            <li key={c.convId} data-hue={hueOf(c.convId)} data-unread={c.unread > 0} data-kind={c.kind}>
              <button type="button" aria-current={selected === c.convId ? 'true' : undefined} onClick={() => onSelect(c.convId)}>
                <span className="chat-avatar" aria-hidden="true">{c.title ? avatarInitial(c.title) : c.convId}</span>
                <span className="chat-conv-title">{c.title ?? `Conversation ${c.convId}`}</span>
                <span className="chat-conv-time" aria-hidden="true">{listTime(latestTime(c))}</span>
                {reactIsNewer(c) && c.lastReact ? (
                  <span className="chat-conv-preview chat-conv-react">
                    <ReactIcon reactKey={c.lastReact.emoji} size={14} className="chat-conv-react-icon" />
                    <span data-testid="react-line">{c.lastReact.by} reacted to your message</span>
                  </span>
                ) : c.preview && <span className="chat-conv-preview">{c.preview}</span>}
                {(c.unread > 0 || (c.reactUnread !== undefined && c.reactUnread > 0)) && (
                  <span className="chat-conv-badges">
                    {c.unread > 0 && (
                      <>
                        <span className="chat-unread" aria-hidden="true">{unreadText(c.unread)}</span>
                        <span className="sr-only">{c.unread} unread</span>
                      </>
                    )}
                    {c.reactUnread !== undefined && c.reactUnread > 0 && (
                      <>
                        <span className="chat-react-badge" aria-hidden="true" data-testid="react-badge">
                          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 21s-8-5.4-8-11a4.6 4.6 0 0 1 8-3 4.6 4.6 0 0 1 8 3c0 5.6-8 11-8 11z" /></svg>
                          {unreadText(c.reactUnread)}
                        </span>
                        <span className="sr-only">{c.reactUnread} unread {c.reactUnread === 1 ? 'reaction' : 'reactions'}</span>
                      </>
                    )}
                  </span>
                )}
                {c.kind === 'direct' && c.peer !== null && presence?.has(c.peer) && (
                  <span className="chat-presence-dot" role="img" aria-label={presence.get(c.peer) ? 'Online' : 'Offline'} data-online={presence.get(c.peer)} />
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </nav>
  );
}
