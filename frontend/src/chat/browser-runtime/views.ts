import type { MessageReacts, StoredMessage } from '@shared/domain/chat-domain';
import type { OutboxEntry } from '@chat/application/engine/persistence';
import type { ChatViewMessage, ChatViewSnapshot, ReactLast } from '@shared/domain/chat-view';
import { CHAT_PAGE } from '@shared/limits';
import { attachmentKind } from '@shared/media';
import type { SessionFailure } from '@chat/application/session/session';
import { WEB_SESSION_LIMITS } from '@chat/application/session/web-session';
import type { Holding } from './holding';

/** G11: unsent rows sit below the sent ones, in client_msg_id order (fixed-width decimal ids: a longer one is later). */
export const byClientMsgId = (a: OutboxEntry, b: OutboxEntry) =>
  a.clientMsgId.length - b.clientMsgId.length || (a.clientMsgId < b.clientMsgId ? -1 : a.clientMsgId > b.clientMsgId ? 1 : 0);

export function mapSent(m: StoredMessage, stored?: MessageReacts): ChatViewMessage {
  const a = m.attachment;
  const rows = stored?.rows ?? [];
  return {
    key: m.clientMsgId ?? `${m.convId}:${m.serverId}`, convId: m.convId, seq: m.serverId, sender: m.sender, body: m.body, ts: m.ts, state: 'sent',
    attachment: a ? { mediaId: a.mediaId, name: a.name, size: a.size, kind: attachmentKind(a.mime) } : null,
    // The stored counts and the set's rev, as the desktop's history page shows them; the Page adds its +1 overlay (§6.5).
    ...(rows.length > 0 && { reacts: { rows, pending: false, failed: false } }),
    ...(stored && stored.reactionRev > 0 && { reactionRev: stored.reactionRev }),
  };
}

export function mapPending(e: OutboxEntry, user: string): ChatViewMessage {
  const a = e.attachment;
  return {
    key: e.clientMsgId, convId: e.convId, seq: null, sender: user, body: e.body, ts: e.ts, state: e.state === 'failed' || e.state === 'uploading' ? e.state : 'pending',
    attachment: a ? { mediaId: a.mediaId ?? null, name: a.name, size: a.size, kind: attachmentKind(a.mime) } : null,
  };
}

/** Why a session refused a command, as the page's error code (or the line it shows as is). */
export function refusal(err: SessionFailure): string {
  switch (err.reason) {
    case 'mediaUnavailable': return 'E_MEDIA_UNAVAILABLE';
    case 'attachmentUnreadable': return 'E_ATTACHMENT_UNREADABLE';
    case 'notSaved': return 'E_ATTACHMENT_NOT_SAVED';
    default: return 'Chat is not connected.';
  }
}

export const pendingOf = (h: Holding, convId: number): ChatViewMessage[] =>
  [...(h.resources?.engine.outbox.values() ?? [])].filter((e) => e.convId === convId).sort(byClientMsgId).map((e) => mapPending(e, h.user));

export function conversationList(h: Holding): number[] {
  return [...h.convs.keys()].sort((a, b) => a - b).slice(0, WEB_SESSION_LIMITS.snapshotConversations);
}

/** One page of history for a conversation (newest `CHAT_PAGE`) plus its outbox, as the attach snapshot shows it. */
export async function conversationPage(h: Holding, convId: number, outbox: Iterable<OutboxEntry>): Promise<ChatViewMessage[]> {
  const page = await h.store!.readHistory(convId, { limit: CHAT_PAGE });
  const view = h.convs.get(convId)!;
  view.lastSeq = page.messages.at(-1)?.serverId ?? 0;
  view.pending.clear();
  const sent = page.messages.map((m) => mapSent(m, page.reacts?.get(m.serverId)));
  view.sentKeys = new Set(sent.filter((m) => !m.key.includes(':')).map((m) => m.key));
  view.seqs = new Set(page.messages.map((m) => m.serverId));
  const pending = [...outbox].filter((e) => e.convId === convId && !view.sentKeys.has(e.clientMsgId)).sort(byClientMsgId).map((e) => mapPending(e, h.user));
  for (const m of pending) view.pending.set(m.key, m.state);
  return [...sent, ...pending];
}

/** The newest page of every listed conversation, as the attach snapshot shows them. */
export async function attachPages(h: Holding, outbox: Iterable<OutboxEntry>): Promise<Record<string, ChatViewMessage[]>> {
  const entries = [...outbox];
  const byConv: Record<string, ChatViewMessage[]> = {};
  for (const convId of conversationList(h)) byConv[convId] = await conversationPage(h, convId, entries);
  return byConv;
}

export function snapshotOf(h: Holding, byConv: Record<string, ChatViewMessage[]>): ChatViewSnapshot {
  const all = Object.values(byConv).flat();
  const pending = all.filter((m) => m.state !== 'sent');
  const sent = all.filter((m) => m.state === 'sent');
  return {
    state: h.conn.state,
    user: h.user,
    server: h.server,
    node: h.conn.node,
    device: h.device,
    conversations: conversationList(h),
    messages: [...sent.slice(-(WEB_SESSION_LIMITS.snapshotMessages - pending.length)), ...pending],
    unread: unreadOf(h),
    reactLast: reactLastOf(h),
  };
}

/** Unread by conversation as the store keeps it (G6: the others' messages above my read id), only those above zero. */
export function unreadOf(h: Holding): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const convId of conversationList(h)) {
    const n = h.unread.get(convId) ?? 0;
    if (n > 0) counts[convId] = n;
  }
  h.unreadPosted = JSON.stringify([counts, reactLastOf(h)]);
  return counts;
}

/** v12: the newest reaction by someone else on my messages, per conversation. */
export function reactLastOf(h: Holding): Record<string, ReactLast> {
  const last: Record<string, ReactLast> = {};
  for (const convId of conversationList(h)) {
    const r = h.reactLast.get(convId);
    if (r) last[convId] = r;
  }
  return last;
}
