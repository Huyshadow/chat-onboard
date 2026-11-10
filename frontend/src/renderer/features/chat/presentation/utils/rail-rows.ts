import type { ConversationTitle } from '@renderer/features/chat/application/directory-port';

/** What a platform knows of a conversation from its messages. */
export interface KnownConversation {
  convId: number;
  preview: string | null;
  lastTs: number | null;
  unread: number;
}

export interface RailRow {
  convId: number;
  title: string | null;
  kind: 'direct' | 'group';
  preview: string | null;
  lastTs: number | null;
  unread: number;
}

/** The list's rows: conversations only the directory knows (a new one has no messages yet) first, then the ones the
 * platform knows in its own order, each named by the directory when it can. Null while neither source has loaded. */
export function mergeRows(known: KnownConversation[] | null, titles: ConversationTitle[]): RailRow[] | null {
  const titleOf = new Map(titles.map((t) => [t.convId, t]));
  const knownIds = new Set(known?.map((k) => k.convId));
  const fresh = titles
    .filter((t) => !knownIds.has(t.convId))
    .map((t): RailRow => ({ convId: t.convId, title: t.title, kind: t.kind, preview: null, lastTs: null, unread: 0 }));
  if (known === null && fresh.length === 0) return null;
  const listed = (known ?? []).map((k): RailRow => {
    const t = titleOf.get(k.convId);
    return { convId: k.convId, title: t?.title ?? null, kind: t?.kind ?? 'group', preview: k.preview, lastTs: k.lastTs, unread: k.unread };
  });
  return [...fresh, ...listed];
}
