import type { DatabaseSync } from 'node:sqlite';
import type { Logger } from '@platform/logger';
import { CHAT_PAGE, ChatMessage, Conversation, type ChatAttachment } from '@shared/ipc/channels/chat';
import { OutboxAttachment, StoredAttachment } from '@shared/ipc/dal';
import { MAX_UNSENT_LISTED, PREVIEW_CHARS } from '@shared/limits';
import { attachmentKind } from '@shared/media';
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
  seq: number | null;
  sender: string | null;
  server_msg_id: string | null;
  body_enc: Uint8Array | null;
  ts: number | null;
  attachment_enc: Uint8Array | null;
}

interface MessageRow {
  conv_id: number;
  seq: number;
  sender: string;
  server_msg_id: string;
  body_enc: Uint8Array;
  ts: number;
  attachment_enc: Uint8Array | null;
  client_msg_id: string | null;
}

interface OutboxListRow {
  client_msg_id: string;
  conv_id: number;
  body_enc: Uint8Array;
  ts: number;
  state: ChatMessage['state'];
  attachment_enc: Uint8Array | null;
}

const decodeStoredAttachment = (key: Buffer, enc: Uint8Array, aad: string): StoredAttachment =>
  StoredAttachment.parse(JSON.parse(open(key, enc, aad)));

export function listConversations(q: QueryContext): { items: Conversation[] } {
  const rows = q.db
    .prepare(
      `SELECT c.conv_id, c.last_seq, c.read_seq, m.message_seq AS seq, m.sender_user_id AS sender, m.server_msg_id, m.body_enc,
         m.created_at AS ts, m.attachment_enc
       FROM conv_state c LEFT JOIN messages m ON m.conv_id = c.conv_id AND m.message_seq = c.cursor AND m.state = 'acked'
       ORDER BY COALESCE(m.created_at, 0) DESC, c.conv_id ASC LIMIT ?`,
    )
    .all(CHAT_PAGE) as unknown as ConvListRow[];
  let skipped = 0;
  let first: { convId: number; seq: number } | undefined;
  const items: Conversation[] = [];
  let dropped = 0;
  for (const r of rows) {
    let preview: string | null = null;
    let lastTs: number | null = null;
    if (r.seq !== null && r.body_enc !== null) {
      try {
        if (typeof r.ts !== 'number' || !Number.isFinite(r.ts)) throw new Error('bad ts');
        if (r.sender === null || r.server_msg_id === null) throw new Error('bad row');
        const body = open(q.key, r.body_enc, aad.message({ convId: r.conv_id, seq: r.seq, sender: r.sender, ts: r.ts, serverMsgId: r.server_msg_id }));
        const name = body || !r.attachment_enc ? '' : decodeStoredAttachment(q.key, r.attachment_enc, aad.messageAttachment(r.conv_id, r.seq)).name;
        preview = (body || name).slice(0, PREVIEW_CHARS);
        lastTs = r.ts;
      } catch {
        skipped += 1;
        first ??= { convId: r.conv_id, seq: r.seq };
      }
    }
    const item = Conversation.safeParse({
      convId: r.conv_id,
      lastSeq: r.last_seq,
      readSeq: r.read_seq,
      unread: Math.max(0, r.last_seq - r.read_seq),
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

export function listMessages(
  q: QueryContext,
  user: string,
  req: { convId: number; beforeSeq?: number; limit: number },
): { messages: ChatMessage[]; hasMore: boolean } {
  const limit = Math.min(req.limit, CHAT_PAGE);
  const convRow = q.db.prepare('SELECT cursor FROM conv_state WHERE conv_id = ?').get(req.convId) as { cursor: number } | undefined;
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
        `SELECT conv_id, message_seq AS seq, sender_user_id AS sender, server_msg_id, body_enc, created_at AS ts, attachment_enc, client_msg_id
         FROM messages WHERE conv_id = ? AND state = 'acked' AND message_seq <= ? ORDER BY message_seq DESC LIMIT ?`,
      )
      .all(req.convId, top, limit + 1) as unknown as MessageRow[];
    hasMore = rows.length > limit;
    for (const r of rows.slice(0, limit).reverse()) {
      try {
        messages.push(
          ChatMessage.parse({
            convId: r.conv_id,
            seq: r.seq,
            clientMsgId: r.client_msg_id,
            sender: r.sender,
            body: open(q.key, r.body_enc, aad.message({ convId: r.conv_id, seq: r.seq, sender: r.sender, ts: r.ts, serverMsgId: r.server_msg_id })),
            ts: r.ts,
            mine: r.sender === user,
            state: 'sent',
            attachment: r.attachment_enc ? viewAttachment(decodeStoredAttachment(q.key, r.attachment_enc, aad.messageAttachment(r.conv_id, r.seq))) : null,
          }),
        );
      } catch {
        skipped += 1;
        first ??= { table: 'messages', convId: r.conv_id, seq: r.seq };
      }
    }
  }

  if (req.beforeSeq === undefined) {
    const rows = q.db
      .prepare(
        'SELECT op_id AS client_msg_id, conv_id, body_enc, ts, state, attachment_enc FROM client_outbox WHERE conv_id = ? ORDER BY position DESC LIMIT ?',
      )
      .all(req.convId, MAX_UNSENT_LISTED) as unknown as OutboxListRow[];
    for (const r of rows.reverse()) {
      try {
        const body = open(q.key, r.body_enc, aad.outbox(r.client_msg_id, r.conv_id));
        let attachment: ChatAttachment | null = null;
        if (r.attachment_enc) {
          const a = OutboxAttachment.parse(JSON.parse(open(q.key, r.attachment_enc, aad.outboxAttachment(r.client_msg_id))));
          attachment = { mediaId: a.mediaId ?? null, name: a.name, size: a.size, kind: attachmentKind(a.mime) };
        }
        messages.push(
          ChatMessage.parse({ convId: r.conv_id, seq: null, clientMsgId: r.client_msg_id, sender: user, body, ts: r.ts, mine: true, state: r.state, attachment }),
        );
      } catch {
        skipped += 1;
        first ??= { table: 'outbox', convId: r.conv_id, clientMsgId: r.client_msg_id };
      }
    }
  }

  if (first) q.log.warn('db.row_unreadable', { ...first, skipped });
  return { messages, hasMore };
}
