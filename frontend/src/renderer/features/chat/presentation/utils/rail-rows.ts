import type { ChatViewMessage, ReactLast } from '@shared/domain/chat-view';
import type { ConversationTitle } from '@renderer/features/chat/application/directory-port';

/** What a platform knows of a conversation from its messages. */
export interface KnownConversation {
  convId: number;
  preview: string | null;
  lastTs: number | null;
  unread: number;
  /** My messages with a reaction not read yet (the reaction badge, v1/5). */
  reactUnread?: number;
  /** The newest reaction by someone else on a message of mine: it can be newer than the last message, and then the row says so. */
  lastReact?: ReactLast;
}

/** One message the search found; the same shape the desktop's search returns. */
export interface RailHit {
  convId: number;
  seq: number;
  sender: string;
  body: string;
  ts: number;
}

export interface RailRow {
  convId: number;
  title: string | null;
  kind: 'direct' | 'group';
  /** The other person's account in a direct chat; presence is asked about this. */
  peer: string | null;
  preview: string | null;
  lastTs: number | null;
  unread: number;
  reactUnread?: number;
  lastReact?: ReactLast;
}

/** A chat's last activity: its newest message or the newest reaction to a message of mine, whichever is later. */
export function activityOf(c: { lastTs: number | null; lastReact?: ReactLast }): number {
  return Math.max(c.lastTs ?? -1, c.lastReact?.at ?? -1);
}

/** The list's rows: conversations only the directory knows (a new one has no messages yet) first, then the ones the
 * platform knows, newest activity first, each named by the directory when it can. Null while neither source has loaded. */
export function mergeRows(known: KnownConversation[] | null, titles: ConversationTitle[]): RailRow[] | null {
  const titleOf = new Map(titles.map((t) => [t.convId, t]));
  const knownIds = new Set(known?.map((k) => k.convId));
  const fresh = titles
    .filter((t) => !knownIds.has(t.convId))
    .map((t): RailRow => ({ convId: t.convId, title: t.title, kind: t.kind, peer: t.peer, preview: null, lastTs: null, unread: 0 }));
  if (known === null && fresh.length === 0) return null;
  const listed = (known ?? []).map((k): RailRow => {
    const t = titleOf.get(k.convId);
    return { convId: k.convId, title: t?.title ?? null, kind: t?.kind ?? 'group', peer: t?.peer ?? null, preview: k.preview, lastTs: k.lastTs, unread: k.unread, ...(k.reactUnread && { reactUnread: k.reactUnread }), ...(k.lastReact && { lastReact: k.lastReact }) };
  });
  // The store orders by message time; a reaction newer than that moves the chat up too (stable, so ties keep its order).
  listed.sort((a, b) => activityOf(b) - activityOf(a));
  return [...fresh, ...listed];
}

/** What the browser knows of each conversation, from the messages the page holds: the newest sent or pending message is
 * the preview and sets the time. The newest activity comes first and one with none yet goes last. Unread
 * comes from the chat Worker's counts, keyed by conversation id; a conversation it does not list has none. */
export function knownFromLoaded(conversations: number[], loaded: readonly ChatViewMessage[], unread: Readonly<Record<string, number>> = {}, reactUnread: Readonly<Record<string, number>> = {}, reactLast: Readonly<Record<string, ReactLast>> = {}): KnownConversation[] {
  const newest = new Map<number, ChatViewMessage>();
  for (const m of loaded) {
    if (m.state === 'failed') continue;
    const current = newest.get(m.convId);
    if (!current || m.ts >= current.ts) newest.set(m.convId, m);
  }
  return conversations
    .map((convId): KnownConversation => {
      const m = newest.get(convId);
      return { convId, preview: m?.body ?? null, lastTs: m?.ts ?? null, unread: unread[convId] ?? 0, ...(reactUnread[convId] && { reactUnread: reactUnread[convId]! }), ...(reactLast[convId] && { lastReact: reactLast[convId]! }) };
    })
    // The last activity orders the list: a new message, or someone reacting to a message of mine.
    .sort((a, b) => activityOf(b) - activityOf(a));
}

export type RailTab = 'all' | 'unread' | 'groups';

/** The rows a tab shows: every row, the ones with unread messages, or only group chats. */
export function filterRows(rows: readonly RailRow[], tab: RailTab): RailRow[] {
  if (tab === 'unread') return rows.filter((r) => r.unread > 0);
  if (tab === 'groups') return rows.filter((r) => r.kind === 'group');
  return [...rows];
}

/** A badge's text: the count, or "99+" above 99. */
export function unreadText(n: number): string {
  return n > 99 ? '99+' : String(n);
}

/** Unread messages across the list, leaving out one conversation (the one being read); 0 while the list has not loaded. */
export function totalUnread(rows: readonly RailRow[] | null, except: number | null = null): number {
  return (rows ?? []).reduce((sum, r) => (r.convId === except ? sum : sum + r.unread), 0);
}
