import type { DatabaseSync } from 'node:sqlite';
import type { Logger } from '@platform/logger';
import { CHAT_PAGE, ChatMessage, Conversation, type ChatAttachment } from '@shared/ipc/channels/chat';
import { OutboxAttachment, StoredAttachment } from '@shared/ipc/dal';
import { MAX_UNSENT_LISTED, PREVIEW_CHARS } from '@shared/limits';
import { attachmentKind } from '@shared/media';
import { reactViewRows } from '@shared/domain/react-state';
import { open } from '../crypto/crypto';
import { aad } from '../crypto/aad';

export interface QueryContext {
  db: DatabaseSync;
  key: Buffer;
  log: Logger;
}

interface ConvListRow {
  conv_id: number;
  last_seq: number;
  read_seq: number;
  unread: number;
  react_unread: number;
  server_id: number | null;
  sender: string | null;
  server_msg_id: string | null;
  body_enc: Uint8Array | null;
  ts: number | null;
  attachment_enc: Uint8Array | null;
}

interface MessageRow {
  conv_id: number;
  server_id: number;
  sender: string;
  server_msg_id: string;
  body_enc: Uint8Array;
  ts: number;
  attachment_enc: Uint8Array | null;
  client_msg_id: string;
}

interface UnsentListRow {
  client_msg_id: string;
  conv_id: number;
  sender: string;
  sender_device_id: string;
  body_enc: Uint8Array;
  ts: number;
  status: ChatMessage['state'];
  attachment_enc: Uint8Array | null;
}

const decodeStoredAttachment = (key: Buffer, enc: Uint8Array, aad: string): StoredAttachment =>
  StoredAttachment.parse(JSON.parse(open(key, enc, aad)));

export function listConversations(q: QueryContext, user: string): { items: Conversation[] } {
  const rows = q.db
    .prepare(
      `SELECT c.conv_id, c.last_seq, COALESCE(r.read_id, 0) AS read_seq, c.unread,
         (SELECT COUNT(*) FROM messages s WHERE s.conv_id = c.conv_id AND s.sender = ? AND s.recalled = 0 AND s.react_stale = 2) AS react_unread, m.server_id, m.sender, m.server_msg_id, m.body_enc, m.ts, m.attachment_enc
       FROM conv_state c LEFT JOIN conv_receipts r ON r.conv_id = c.conv_id AND r.user_id = ?
       LEFT JOIN messages m ON m.conv_id = c.conv_id AND m.server_id = c.cursor
       ORDER BY COALESCE(m.ts, 0) DESC, c.conv_id ASC LIMIT ?`,
    )
    .all(user, user, CHAT_PAGE) as unknown as ConvListRow[];
  // v12: the newest reaction by someone else on a message of mine, newest `reacted_at` first (the `who` rows of my own messages only).
  const newestReact = q.db.prepare(
    `SELECT r.user_id, r.react_key, r.reacted_at FROM message_reacts r JOIN messages s ON s.conv_id = r.conv_id AND s.server_id = r.server_id
     WHERE r.conv_id = ? AND s.sender = ? AND s.recalled = 0 AND r.user_id NOT IN ('', ?) AND r.reacted_at IS NOT NULL
     ORDER BY r.reacted_at DESC LIMIT 1`,
  );
  let skipped = 0;
  let first: { convId: number; serverId: number } | undefined;
  const items: Conversation[] = [];
  let dropped = 0;
  for (const r of rows) {
    let preview: string | null = null;
    let lastTs: number | null = null;
    if (r.server_id !== null && r.body_enc !== null) {
      try {
        if (typeof r.ts !== 'number' || !Number.isFinite(r.ts)) throw new Error('bad ts');
        if (r.sender === null || r.server_msg_id === null) throw new Error('bad row');
        const body = open(q.key, r.body_enc, aad.message({ convId: r.conv_id, serverId: r.server_id, sender: r.sender, ts: r.ts, serverMsgId: r.server_msg_id }));
        const name = body || !r.attachment_enc ? '' : decodeStoredAttachment(q.key, r.attachment_enc, aad.messageAttachment(r.conv_id, r.server_id)).name;
        preview = (body || name).slice(0, PREVIEW_CHARS);
        lastTs = r.ts;
      } catch {
        skipped += 1;
        first ??= { convId: r.conv_id, serverId: r.server_id };
      }
    }
    const react = newestReact.get(r.conv_id, user, user) as { user_id: string; react_key: string; reacted_at: number } | undefined;
    const item = Conversation.safeParse({
      convId: r.conv_id,
      lastSeq: r.last_seq,
      readSeq: r.read_seq,
      // G6: the exact count kept in conv_state, recounted in every transaction that changes the rows or my read id.
      unread: r.unread,
      // v12: my messages with a newer reaction known but not pulled yet (`react_stale = 2`), the chat's badge.
      ...(r.react_unread > 0 && { reactUnread: r.react_unread }),
      ...(react && { lastReact: { at: react.reacted_at, by: react.user_id, emoji: react.react_key } }),
      preview,
      lastTs,
    });
    if (item.success) items.push(item.data);
    else dropped += 1;
  }
  if (first) q.log.warn('db.row_unreadable', { table: 'messages', ...first, skipped });
  if (dropped > 0) q.log.warn('db.row_unreadable', { table: 'conv_state', skipped: dropped });
  return { items };
}

const viewAttachment = (a: StoredAttachment): ChatAttachment => ({ mediaId: a.mediaId, name: a.name, size: a.size, kind: attachmentKind(a.mime) });

/**
 * The counts the server confirmed, read in one range over the page's server_ids, and each message's `reaction_rev`
 * (what the Page's +1 overlay is measured against, D1). My taps still on their way are not here: the Page adds them as an
 * overlay (§6.5).
 */
function attachReacts(q: QueryContext, convId: number, messages: ChatMessage[]) {
  const first = messages[0]?.seq;
  const last = messages.at(-1)?.seq;
  if (first == null || last == null) return;
  const rows = q.db
    .prepare('SELECT server_id, user_id, react_key, count FROM message_reacts WHERE conv_id = ? AND server_id BETWEEN ? AND ? ORDER BY server_id, user_id, react_key')
    .all(convId, first, last) as unknown as { server_id: number; user_id: string; react_key: string; count: number }[];
  const revs = new Map(
    (q.db
      .prepare('SELECT server_id, reaction_rev FROM messages WHERE conv_id = ? AND server_id BETWEEN ? AND ? AND reaction_rev > 0')
      .all(convId, first, last) as unknown as { server_id: number; reaction_rev: number }[]).map((r) => [r.server_id, r.reaction_rev]),
  );
  const stored = new Map<number, { userId: string; reactKey: string; count: number }[]>();
  for (const r of rows) {
    const list = stored.get(r.server_id) ?? [];
    list.push({ userId: r.user_id, reactKey: r.react_key, count: r.count });
    stored.set(r.server_id, list);
  }
  for (const m of messages) {
    // The stored rows (an aggregate per emoji, mine, who) become the rows the view draws.
    const list = m.seq !== null ? reactViewRows(stored.get(m.seq) ?? []) : [];
    if (list.length > 0) m.reacts = { rows: list, pending: false, failed: false };
    const rev = m.seq !== null ? revs.get(m.seq) : undefined;
    if (rev !== undefined) m.reactionRev = rev;
  }
}

export function listMessages(
  q: QueryContext,
  user: string,
  req: { convId: number; beforeSeq?: number; limit: number },
): { messages: ChatMessage[]; hasMore: boolean } {
  const limit = Math.min(req.limit, CHAT_PAGE);
  const convRow = q.db.prepare('SELECT cursor, history_from FROM conv_state WHERE conv_id = ?').get(req.convId) as { cursor: number; history_from: number | null } | undefined;
  const conv = convRow && Number.isInteger(convRow.cursor) && convRow.cursor >= 0 ? convRow : undefined;
  if (convRow && !conv) q.log.warn('db.row_unreadable', { table: 'conv_state', convId: req.convId, skipped: 1 });
  const messages: ChatMessage[] = [];
  let hasMore = false;
  let skipped = 0;
  let first: { table: string; convId: number; seq?: number; clientMsgId?: string } | undefined;

  if (conv) {
    const top = Math.min(conv.cursor, (req.beforeSeq ?? Infinity) - 1);
    const rows = q.db
      .prepare(
        'SELECT conv_id, server_id, sender, server_msg_id, body_enc, ts, attachment_enc, client_msg_id FROM messages WHERE conv_id = ? AND server_id <= ? ORDER BY server_id DESC LIMIT ?',
      )
      .all(req.convId, top, limit + 1) as unknown as MessageRow[];
    // Older rows stored here, or (G7) older ones still on the server: history has not reached the start (history_from 0)
    // and the oldest row shown is not the first.
    const oldest = rows.slice(0, limit).at(-1)?.server_id;
    hasMore = rows.length > limit || (conv.history_from !== 0 && oldest !== undefined && oldest > 1);
    for (const r of rows.slice(0, limit).reverse()) {
      try {
        messages.push(
          ChatMessage.parse({
            convId: r.conv_id,
            seq: r.server_id,
            // '~conv:server_id' keys a row whose client_msg_id the wire did not carry: not an id the view can use.
            clientMsgId: r.client_msg_id.startsWith('~') ? null : r.client_msg_id,
            sender: r.sender,
            body: open(q.key, r.body_enc, aad.message({ convId: r.conv_id, serverId: r.server_id, sender: r.sender, ts: r.ts, serverMsgId: r.server_msg_id })),
            ts: r.ts,
            mine: r.sender === user,
            state: 'sent',
            attachment: r.attachment_enc ? viewAttachment(decodeStoredAttachment(q.key, r.attachment_enc, aad.messageAttachment(r.conv_id, r.server_id))) : null,
          }),
        );
      } catch {
        skipped += 1;
        first ??= { table: 'messages', convId: r.conv_id, seq: r.server_id };
      }
    }
    attachReacts(q, req.convId, messages);
  }

  if (req.beforeSeq === undefined) {
    const rows = q.db
      .prepare(
        // G11: unsent rows (server_id NULL) sit below the sent ones, in client_msg_id order: fixed-width decimal ids from
        // the clock, so a longer id is a later one. They are always mine (this device's).
        `SELECT client_msg_id, conv_id, sender, sender_device_id, body_enc, ts, status, attachment_enc FROM messages
         WHERE conv_id = ? AND status <> 'sent' ORDER BY length(client_msg_id) DESC, client_msg_id DESC LIMIT ?`,
      )
      .all(req.convId, MAX_UNSENT_LISTED) as unknown as UnsentListRow[];
    for (const r of rows.reverse()) {
      try {
        const k = { sender: r.sender, senderDeviceId: r.sender_device_id, clientMsgId: r.client_msg_id };
        const body = open(q.key, r.body_enc, aad.unsent({ ...k, convId: r.conv_id }));
        let attachment: ChatAttachment | null = null;
        if (r.attachment_enc) {
          const a = OutboxAttachment.parse(JSON.parse(open(q.key, r.attachment_enc, aad.unsentAttachment(k))));
          attachment = { mediaId: a.mediaId ?? null, name: a.name, size: a.size, kind: attachmentKind(a.mime) };
        }
        messages.push(
          ChatMessage.parse({ convId: r.conv_id, seq: null, clientMsgId: r.client_msg_id, sender: user, body, ts: r.ts, mine: true, state: r.status, attachment }),
        );
      } catch {
        skipped += 1;
        first ??= { table: 'messages', convId: r.conv_id, clientMsgId: r.client_msg_id };
      }
    }
  }

  if (first) q.log.warn('db.row_unreadable', { ...first, skipped });
  return { messages, hasMore };
}
