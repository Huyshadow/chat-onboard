import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { aad } from '../crypto/aad';
import type { Logger } from '@platform/logger';
import type { ChatMessage, ChatSearchHit, Conversation } from '@shared/ipc/channels/chat';
import {
  ChatSnapshot,
  ConvMeta,
  OutboxAttachment,
  OutboxEntry as OutboxEntrySchema,
  StoredAttachment,
  type OutboxEntry,
  type StoredMessage,
} from '@shared/ipc/dal';
import { MAX_DAL_CONVS, MAX_DAL_OUTBOX } from '@shared/limits';
import { open, seal } from '../crypto/crypto';
import { createDraftStore } from './drafts';
import { searchMessages } from './message-search';
import { listConversations, listMessages } from './queries';
import { createReactionStore, type SqliteReactionStore } from './reactions';
import { applySchema } from './schema';

export interface ChatDatabase {
  load(): ChatSnapshot;
  appendPage(page: { convId: number; messages: StoredMessage[]; meta: ConvMeta }): number;
  saveState(snapshot: ChatSnapshot): void;
  conversations(): { items: Conversation[] };
  messages(user: string, req: { convId: number; beforeSeq?: number; limit: number }): { messages: ChatMessage[]; hasMore: boolean };
  search(query: string, signal?: AbortSignal): Promise<{ hits: ChatSearchHit[] }>;
  mediaInfo(mediaId: string): StoredAttachment | null;
  loadDraft(convId: number): { text: string };
  saveDraft(convId: number, text: string): { saved: true };
  clearDrafts(): void;
  /** Frames, event cursors and the offline caches (schema v4). */
  reactions: SqliteReactionStore;
  checkpoint(): void;
  close(): void;
}

export class KeyMismatchError extends Error {
  override name = 'KeyMismatchError';
  constructor() {
    super('database key does not match');
  }
}

export class InterruptedImportError extends Error {
  override name = 'InterruptedImportError';
  constructor() { super('interrupted legacy import'); }
}

const CANARY_KEY = 'canary';
const CANARY_AAD = 'deskflow:canary';
const CANARY_TEXT = 'deskflow-db-canary-v1';

interface ConvRow {
  conv_id: number;
  cursor: number;
  last_seq: number;
  read_seq: number;
}

interface OutboxRow {
  client_msg_id: string;
  conv_id: number;
  body_enc: Uint8Array;
  ts: number;
  state: OutboxEntry['state'];
  attachment_enc: Uint8Array | null;
}

interface AttachmentRow {
  conv_id: number;
  seq: number;
  attachment_enc: Uint8Array;
}

function verifyCanary(db: DatabaseSync, key: Buffer): void {
  const row = db.prepare('SELECT v FROM ids WHERE k = ?').get(CANARY_KEY) as { v: string } | undefined;
  if (!row) {
    const sealed = db.prepare('SELECT conv_id, seq, sender, ts, server_msg_id, body_enc FROM messages LIMIT 1').get() as
      | { conv_id: number; seq: number; sender: string; ts: number; server_msg_id: string; body_enc: Uint8Array }
      | undefined;
    const queued = sealed
      ? undefined
      : (db.prepare('SELECT client_msg_id, conv_id, body_enc FROM outbox LIMIT 1').get() as
          | { client_msg_id: string; conv_id: number; body_enc: Uint8Array }
          | undefined);
    try {
      if (sealed) open(key, sealed.body_enc, aad.message({ convId: sealed.conv_id, seq: sealed.seq, sender: sealed.sender, ts: sealed.ts, serverMsgId: sealed.server_msg_id }));
      else if (queued) open(key, queued.body_enc, aad.outbox(queued.client_msg_id, queued.conv_id));
    } catch {
      throw new KeyMismatchError();
    }
    db.prepare('INSERT INTO ids (k, v) VALUES (?, ?)').run(CANARY_KEY, seal(key, CANARY_TEXT, CANARY_AAD).toString('base64'));
    return;
  }
  try {
    if (open(key, Buffer.from(row.v, 'base64'), CANARY_AAD) === CANARY_TEXT) return;
  } catch {
    throw new KeyMismatchError();
  }
  throw new KeyMismatchError();
}

export function openChatDatabase(opts: { file: string; key: Buffer; log: Logger }): ChatDatabase {
  const { key, log } = opts;
  const lifetime = new AbortController();
  const db = new DatabaseSync(opts.file);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA foreign_keys = ON');
    applySchema(db);
    verifyCanary(db, key);
    if (db.prepare("SELECT 1 FROM ids WHERE k = 'migrating'").get()) throw new InterruptedImportError();
  } catch (err) {
    db.close();
    throw err;
  }

  const insertMessage = db.prepare(
    'INSERT OR IGNORE INTO messages (conv_id, seq, server_msg_id, sender, body_enc, ts, attachment_enc, media_id, client_msg_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const upsertConv = db.prepare(
    'INSERT INTO conv_state (conv_id, cursor, last_seq, read_seq) VALUES (?, ?, ?, ?) ON CONFLICT (conv_id) DO UPDATE SET cursor = excluded.cursor, last_seq = excluded.last_seq, read_seq = excluded.read_seq',
  );
  const clearOutbox = db.prepare('DELETE FROM outbox');
  const insertOutbox = db.prepare(
    'INSERT INTO outbox (client_msg_id, conv_id, body_enc, ts, state, attachment_enc, media_id, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const upsertId = db.prepare('INSERT INTO ids (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v');
  const selectConvs = db.prepare('SELECT conv_id, cursor, last_seq, read_seq FROM conv_state ORDER BY conv_id LIMIT ?');
  const selectOutbox = db.prepare(
    'SELECT client_msg_id, conv_id, body_enc, ts, state, attachment_enc FROM outbox ORDER BY position LIMIT ?',
  );
  const selectId = db.prepare('SELECT v FROM ids WHERE k = ?');
  const selectMessageMedia = db.prepare(
    'SELECT conv_id, seq, attachment_enc FROM messages WHERE media_id = ? AND attachment_enc IS NOT NULL LIMIT 1',
  );
  const selectOutboxMedia = db.prepare(
    'SELECT client_msg_id, attachment_enc FROM outbox WHERE media_id = ? AND attachment_enc IS NOT NULL LIMIT 1',
  );

  function transaction<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function storeMessage(m: StoredMessage): number {
    const params: SQLInputValue[] = [
      m.convId,
      m.seq,
      m.serverMsgId,
      m.sender,
      seal(key, m.body, aad.message(m)),
      m.ts,
      m.attachment ? seal(key, JSON.stringify(m.attachment), aad.messageAttachment(m.convId, m.seq)) : null,
      m.attachment?.mediaId ?? null,
      m.clientMsgId ?? null,
    ];
    return Number(insertMessage.run(...params).changes);
  }

  function writeState(snapshot: ChatSnapshot): void {
    clearOutbox.run();
    snapshot.outbox.forEach((e, position) => {
      const params: SQLInputValue[] = [
        e.clientMsgId,
        e.convId,
        seal(key, e.body, aad.outbox(e.clientMsgId, e.convId)),
        e.ts,
        e.state,
        e.attachment ? seal(key, JSON.stringify(e.attachment), aad.outboxAttachment(e.clientMsgId)) : null,
        e.attachment?.mediaId ?? null,
        position,
      ];
      insertOutbox.run(...params);
    });
    for (const meta of snapshot.convs) putConv(meta);
    upsertId.run('lastClientId', String(snapshot.lastClientId));
    upsertId.run('recentRequests', JSON.stringify(snapshot.recentRequests));
  }

  function putConv(meta: ConvMeta): void {
    upsertConv.run(meta.convId, meta.cursor, meta.lastSeq, meta.readSeq);
  }

  function readId(k: string): string | undefined {
    return (selectId.get(k) as { v: string } | undefined)?.v;
  }

  log.info('db.opened');

  const reactions = createReactionStore(db, key, log, transaction);
  // One range read per page, not two queries per message; the primary key (conv_id, seq, ...) covers it. A cleared
  // member keeps a marker row (react_key '', count 0) that is not shown.
  const selectPageReacts = db.prepare(
    "SELECT seq, user_id, react_key, count FROM message_reacts WHERE conv_id = ? AND seq BETWEEN ? AND ? AND react_key <> '' ORDER BY seq, user_id, react_key",
  );

  return {
    ...createDraftStore(db, key, transaction),
    reactions,
    load() {
      const convs: ConvMeta[] = [];
      let badConvs = 0;
      const convRows = selectConvs.all(MAX_DAL_CONVS + 1) as unknown as ConvRow[];
      if (convRows.length > MAX_DAL_CONVS) log.warn('db.load_capped', { table: 'conv_state', cap: MAX_DAL_CONVS });
      for (const r of convRows.slice(0, MAX_DAL_CONVS)) {
        const parsed = ConvMeta.safeParse({ convId: r.conv_id, cursor: r.cursor, lastSeq: r.last_seq, readSeq: r.read_seq });
        if (parsed.success) convs.push(parsed.data);
        else badConvs += 1;
      }
      if (badConvs > 0) log.warn('db.row_unreadable', { table: 'conv_state', skipped: badConvs });
      const outbox: OutboxEntry[] = [];
      let skipped = 0;
      let firstSkipped: string | undefined;
      const outboxRows = selectOutbox.all(MAX_DAL_OUTBOX + 1) as unknown as OutboxRow[];
      if (outboxRows.length > MAX_DAL_OUTBOX) log.warn('db.load_capped', { table: 'outbox', cap: MAX_DAL_OUTBOX });
      for (const r of outboxRows.slice(0, MAX_DAL_OUTBOX)) {
        try {
          const candidate: Record<string, unknown> = {
            clientMsgId: r.client_msg_id,
            convId: r.conv_id,
            body: open(key, r.body_enc, aad.outbox(r.client_msg_id, r.conv_id)),
            ts: r.ts,
            state: r.state,
          };
          if (r.attachment_enc) {
            candidate['attachment'] = JSON.parse(open(key, r.attachment_enc, aad.outboxAttachment(r.client_msg_id)));
          }
          outbox.push(OutboxEntrySchema.parse(candidate));
        } catch {
          skipped += 1;
          firstSkipped ??= r.client_msg_id;
        }
      }
      if (skipped > 0) log.warn('db.row_unreadable', { table: 'outbox', clientMsgId: firstSkipped, skipped });
      let lastClientId = 0;
      const lastRaw = readId('lastClientId');
      if (lastRaw !== undefined) {
        const parsed = ChatSnapshot.shape.lastClientId.safeParse(Number(lastRaw));
        if (parsed.success) lastClientId = parsed.data;
        else log.warn('db.row_unreadable', { table: 'ids', key: 'lastClientId' });
      }
      let recentRequests: ChatSnapshot['recentRequests'] = [];
      try {
        const recentRaw = readId('recentRequests');
        if (recentRaw !== undefined) recentRequests = ChatSnapshot.shape.recentRequests.parse(JSON.parse(recentRaw));
      } catch {
        log.warn('db.row_unreadable', { table: 'ids', key: 'recentRequests' });
      }
      return { convs, outbox, lastClientId, recentRequests };
    },

    appendPage({ convId, messages, meta }) {
      return transaction(() => {
        let inserted = 0;
        for (const m of messages) inserted += storeMessage(m);
        putConv({ ...meta, convId });
        return inserted;
      });
    },

    saveState(snapshot) {
      transaction(() => writeState(snapshot));
    },

    conversations() {
      return listConversations({ db, key, log });
    },

    messages(user, req) {
      const page = listMessages({ db, key, log }, user, req);
      // Multi-react: each stored message carries everyone's taps, so a window draws them from the page it reads.
      const sent = page.messages.filter((m) => m.seq !== null);
      if (sent.length === 0) return page;
      const rows = selectPageReacts.all(req.convId, sent[0]!.seq, sent.at(-1)!.seq) as unknown as { seq: number; user_id: string; react_key: string; count: number }[];
      const bySeq = new Map<number, NonNullable<ChatMessage['reacts']>>();
      for (const r of rows) {
        const list = bySeq.get(r.seq) ?? [];
        list.push({ userId: r.user_id, reactKey: r.react_key, count: r.count });
        bySeq.set(r.seq, list);
      }
      for (const m of sent) {
        const list = bySeq.get(m.seq!);
        if (list) m.reacts = list;
      }
      return page;
    },

    search(query, signal) {
      return searchMessages({ db, key, log }, query, signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal);
    },

    mediaInfo(mediaId) {
      const stored = selectMessageMedia.get(mediaId) as AttachmentRow | undefined;
      if (stored) {
        try {
          const att = StoredAttachment.parse(JSON.parse(open(key, stored.attachment_enc, aad.messageAttachment(stored.conv_id, stored.seq))));
          if (att.mediaId !== mediaId) throw new Error('media id mismatch');
          return att;
        } catch {
          log.warn('db.row_unreadable', { table: 'messages', convId: stored.conv_id, seq: stored.seq });
        }
      }
      const queued = selectOutboxMedia.get(mediaId) as { client_msg_id: string; attachment_enc: Uint8Array } | undefined;
      if (!queued) return null;
      try {
        const att = OutboxAttachment.parse(JSON.parse(open(key, queued.attachment_enc, aad.outboxAttachment(queued.client_msg_id))));
        if (att.mediaId !== mediaId || !att.sha256) return null;
        return { mediaId: att.mediaId, name: att.name, size: att.size, mime: att.mime, sha256: att.sha256 };
      } catch {
        log.warn('db.row_unreadable', { table: 'outbox', clientMsgId: queued.client_msg_id });
        return null;
      }
    },

    checkpoint() {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    },

    close() {
      lifetime.abort();
      db.close();
    },
  };
}
