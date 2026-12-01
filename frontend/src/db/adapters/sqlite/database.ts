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
import type { ReceiptRow, SyncPage } from '@shared/domain/chat-domain';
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
  /** v1 ERD: messages, `synced_id` and `pts` of one inbound page in ONE transaction; none of the three changes if any write throws. */
  applyUpdates(page: SyncPage): void;
  /** conv_state.history_from: null when no history was loaded, 0 when nothing older is left on the server. */
  loadHistoryFrom(convId: number): number | null;
  /** One history page (G7): rows, history_from, the view head and unread in one transaction; never synced_id or pts. */
  saveHistory(convId: number, messages: StoredMessage[], historyFrom: number): void;
  loadPts(): number;
  loadServerOffset(): number;
  saveServerOffset(offsetMs: number): void;
  loadSyncedIds(): Map<number, number>;
  saveReceipts(rows: ReceiptRow[]): void;
  loadReceipts(): ReceiptRow[];
  /** Empties messages, conv_state, conv_receipts (and the reaction rows of the dropped messages); keeps the outbox, drafts and the account row. */
  clearCacheKeepUnsent(): void;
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
  server_id: number;
  attachment_enc: Uint8Array;
}

function verifyCanary(db: DatabaseSync, key: Buffer): void {
  const row = db.prepare('SELECT v FROM ids WHERE k = ?').get(CANARY_KEY) as { v: string } | undefined;
  if (!row) {
    const sealed = db.prepare('SELECT conv_id, server_id, sender, ts, server_msg_id, body_enc FROM messages LIMIT 1').get() as
      | { conv_id: number; server_id: number; sender: string; ts: number; server_msg_id: string; body_enc: Uint8Array }
      | undefined;
    const queued = sealed
      ? undefined
      : (db.prepare('SELECT client_msg_id, conv_id, body_enc FROM outbox LIMIT 1').get() as
          | { client_msg_id: string; conv_id: number; body_enc: Uint8Array }
          | undefined);
    try {
      if (sealed) open(key, sealed.body_enc, aad.message({ convId: sealed.conv_id, serverId: sealed.server_id, sender: sealed.sender, ts: sealed.ts, serverMsgId: sealed.server_msg_id }));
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

/** The user and device this file belongs to: what `account_store` is keyed and filled with. */
export interface DbAccount {
  userId: string;
  deviceId: string;
}

export function openChatDatabase(opts: { file: string; key: Buffer; log: Logger; account?: DbAccount }): ChatDatabase {
  const { key, log } = opts;
  const account: DbAccount = opts.account ?? { userId: '', deviceId: '' };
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
    // Only the first copy sets reaction_played_rev: a re-sent copy is ignored whole.
    'INSERT OR IGNORE INTO messages (conv_id, server_id, server_msg_id, sender, body_enc, ts, attachment_enc, media_id, client_msg_id, reaction_played_rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  // The window's view columns only go up: a snapshot captured before an applyUpdates landed must not undo it.
  const upsertConv = db.prepare(
    `INSERT INTO conv_state (conv_id, cursor, last_seq, read_seq) VALUES (?, ?, ?, ?) ON CONFLICT (conv_id) DO UPDATE SET
       cursor = MAX(cursor, excluded.cursor), last_seq = MAX(last_seq, excluded.last_seq), read_seq = MAX(read_seq, excluded.read_seq)`,
  );
  // applyUpdates: a stored message raises the view head; my own message (or a READ) raises my read id (spec G6: the
  // unread count, last_seq - read_seq, is recomputed in the same transaction as every apply).
  const raiseHead = db.prepare(
    'INSERT INTO conv_state (conv_id, cursor, last_seq) VALUES (?, ?, ?) ON CONFLICT (conv_id) DO UPDATE SET cursor = MAX(cursor, excluded.cursor), last_seq = MAX(last_seq, excluded.last_seq)',
  );
  const raiseRead = db.prepare(
    'INSERT INTO conv_state (conv_id, read_seq) VALUES (?, ?) ON CONFLICT (conv_id) DO UPDATE SET read_seq = MAX(read_seq, excluded.read_seq)',
  );
  // G5: a recalled message keeps its row, without its body and attachment (as the server keeps it), marked recalled.
  const selectForRecall = db.prepare('SELECT sender, server_msg_id, ts FROM messages WHERE conv_id = ? AND server_id = ?');
  const blankMessage = db.prepare('UPDATE messages SET body_enc = ?, attachment_enc = NULL, media_id = NULL, recalled = 1 WHERE conv_id = ? AND server_id = ?');
  // G6: unread is the exact count of the others' messages above my read id; a recalled one is not counted (G5).
  const recountUnread = db.prepare(
    `UPDATE conv_state SET unread = (SELECT COUNT(*) FROM messages m WHERE m.conv_id = conv_state.conv_id AND m.server_id > conv_state.read_seq
       AND m.sender <> ? AND m.recalled = 0) WHERE conv_id = ?`,
  );
  const selectReadSeq = db.prepare('SELECT read_seq FROM conv_state WHERE conv_id = ?');
  // too_far (D2): a conversation whose head moved past my synced_id loses its sent rows and their reactions.
  const selectSyncedOf = db.prepare('SELECT synced_id FROM conv_state WHERE conv_id = ?');
  const deleteMessagesOf = db.prepare('DELETE FROM messages WHERE conv_id = ?');
  const deleteReactsOf = db.prepare('DELETE FROM message_reacts WHERE conv_id = ?');
  const resetToHead = db.prepare(
    `INSERT INTO conv_state (conv_id, synced_id, history_from, cursor, last_seq, read_seq) VALUES (?, ?, NULL, ?, ?, ?) ON CONFLICT (conv_id) DO UPDATE SET
       synced_id = MAX(synced_id, excluded.synced_id), history_from = NULL, cursor = excluded.cursor, last_seq = excluded.last_seq,
       read_seq = MAX(read_seq, excluded.read_seq)`,
  );
  // History (G7) only lowers history_from (0: nothing older is left); it never touches synced_id or pts.
  const lowerHistoryFrom = db.prepare(
    `INSERT INTO conv_state (conv_id, history_from) VALUES (?, ?) ON CONFLICT (conv_id) DO UPDATE SET
       history_from = CASE WHEN history_from IS NULL THEN excluded.history_from ELSE MIN(history_from, excluded.history_from) END`,
  );
  const selectHistoryFrom = db.prepare('SELECT history_from FROM conv_state WHERE conv_id = ?');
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
  // account_store: one row per file. pts only goes up (spec F4); the server offset is replaced.
  const upsertPts = db.prepare(
    'INSERT INTO account_store (user_id, device_id, pts) VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET pts = MAX(pts, excluded.pts)',
  );
  // A too_far snapshot after a server wipe may lower pts (spec F6): written exactly as given.
  const setPts = db.prepare(
    'INSERT INTO account_store (user_id, device_id, pts) VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET pts = excluded.pts',
  );
  const upsertOffset = db.prepare(
    'INSERT INTO account_store (user_id, device_id, pts, server_offset) VALUES (?, ?, 0, ?) ON CONFLICT (user_id) DO UPDATE SET server_offset = excluded.server_offset',
  );
  const selectAccount = db.prepare('SELECT pts, server_offset FROM account_store WHERE user_id = ?');
  const raiseSynced = db.prepare(
    'INSERT INTO conv_state (conv_id, synced_id) VALUES (?, ?) ON CONFLICT (conv_id) DO UPDATE SET synced_id = MAX(synced_id, excluded.synced_id)',
  );
  const selectSynced = db.prepare('SELECT conv_id, synced_id FROM conv_state WHERE synced_id > 0 ORDER BY conv_id LIMIT ?');
  const upsertReceipt = db.prepare(
    `INSERT INTO conv_receipts (conv_id, user_id, delivered_id, read_id, read_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (conv_id, user_id) DO UPDATE SET
       delivered_id = MAX(delivered_id, excluded.delivered_id),
       read_at = CASE WHEN excluded.read_id > read_id THEN COALESCE(excluded.read_at, read_at) ELSE read_at END,
       read_id = MAX(read_id, excluded.read_id)`,
  );
  const selectReceipts = db.prepare('SELECT conv_id, user_id, delivered_id, read_id, read_at FROM conv_receipts ORDER BY conv_id, user_id');
  const selectMessageMedia = db.prepare(
    'SELECT conv_id, server_id, attachment_enc FROM messages WHERE media_id = ? AND attachment_enc IS NOT NULL LIMIT 1',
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
      m.serverId,
      m.serverMsgId,
      m.sender,
      seal(key, m.body, aad.message(m)),
      m.ts,
      m.attachment ? seal(key, JSON.stringify(m.attachment), aad.messageAttachment(m.convId, m.serverId)) : null,
      m.attachment?.mediaId ?? null,
      m.clientMsgId ?? null,
      m.reactionRev ?? 0,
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
    const before = (selectReadSeq.get(meta.convId) as { read_seq: number } | undefined)?.read_seq;
    upsertConv.run(meta.convId, meta.cursor, meta.lastSeq, meta.readSeq);
    // Marking read raises read_seq: unread is recounted in the same transaction (G6).
    if (before === undefined || meta.readSeq > before) recount(meta.convId);
  }

  function recount(convId: number): void {
    recountUnread.run(account.userId, convId);
  }

  function readId(k: string): string | undefined {
    return (selectId.get(k) as { v: string } | undefined)?.v;
  }

  /** too_far (D2): clears only the conversations whose head moved past my synced_id; my read id for all of them. */
  function takeHeads(heads: NonNullable<SyncPage['heads']>, touched: Set<number>): void {
    for (const h of heads) {
      const synced = (selectSyncedOf.get(h.convId) as { synced_id: number } | undefined)?.synced_id ?? 0;
      if (h.lastServerId > synced) {
        deleteMessagesOf.run(h.convId);
        deleteReactsOf.run(h.convId);
        resetToHead.run(h.convId, h.lastServerId, h.lastServerId, h.lastServerId, h.readId);
      } else {
        raiseRead.run(h.convId, h.readId);
      }
      upsertReceipt.run(h.convId, account.userId, h.readId, h.readId, null);
      touched.add(h.convId);
    }
  }

  function applyUpdates(page: SyncPage): void {
    // pts and synced_id go first: a throw from any later write must roll all of it back, and the tests rely on that order.
    transaction(() => {
      (page.snapshot ? setPts : upsertPts).run(account.userId, account.deviceId, page.pts);
      const touched = new Set<number>();
      if (page.snapshot && page.heads) takeHeads(page.heads, touched);
      for (const [convId, syncedId] of page.syncedIds) raiseSynced.run(convId, syncedId);
      for (const m of page.messages) {
        storeMessage(m);
        raiseHead.run(m.convId, m.serverId, m.serverId);
        touched.add(m.convId);
      }
      for (const [convId, readId] of page.readIds ?? []) {
        raiseRead.run(convId, readId);
        touched.add(convId);
      }
      for (const { convId, serverId } of page.recalls ?? []) {
        if (blank(convId, serverId)) touched.add(convId);
      }
      // G6: in the same transaction as every apply.
      for (const convId of touched) recount(convId);
    });
  }

  /** G5: the stored row keeps its place without its body and attachment, marked recalled. False when it is not stored. */
  function blank(convId: number, serverId: number): boolean {
    const row = selectForRecall.get(convId, serverId) as { sender: string; server_msg_id: string; ts: number } | undefined;
    if (!row) return false;
    blankMessage.run(seal(key, '', aad.message({ convId, serverId, sender: row.sender, ts: row.ts, serverMsgId: row.server_msg_id })), convId, serverId);
    return true;
  }

  function saveHistory(convId: number, messages: StoredMessage[], historyFrom: number): void {
    transaction(() => {
      let top = 0;
      for (const m of messages) {
        if (m.convId !== convId) continue;
        storeMessage(m);
        // Recalled on the server already: a new row is stored blank and marked, a stored one loses its body now.
        if (m.recalled) blank(convId, m.serverId);
        top = Math.max(top, m.serverId);
      }
      lowerHistoryFrom.run(convId, historyFrom);
      // The view head covers what history brought, so the rows are listed; synced_id stays where getDifference left it.
      if (top > 0) raiseHead.run(convId, top, top);
      recount(convId);
    });
  }

  log.info('db.opened');

  return {
    ...createDraftStore(db, key, transaction),
    reactions: createReactionStore(db, key, log, transaction),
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
        recount(convId);
        return inserted;
      });
    },

    saveState(snapshot) {
      transaction(() => writeState(snapshot));
    },

    applyUpdates,
    saveHistory,

    loadHistoryFrom(convId) {
      return (selectHistoryFrom.get(convId) as { history_from: number | null } | undefined)?.history_from ?? null;
    },

    loadPts() {
      return (selectAccount.get(account.userId) as { pts: number } | undefined)?.pts ?? 0;
    },

    loadServerOffset() {
      return (selectAccount.get(account.userId) as { server_offset: number } | undefined)?.server_offset ?? 0;
    },

    saveServerOffset(offsetMs) {
      upsertOffset.run(account.userId, account.deviceId, offsetMs);
    },

    loadSyncedIds() {
      return new Map((selectSynced.all(MAX_DAL_CONVS) as { conv_id: number; synced_id: number }[]).map((r) => [r.conv_id, r.synced_id]));
    },

    saveReceipts(rows) {
      transaction(() => {
        for (const r of rows) upsertReceipt.run(r.convId, r.userId, r.deliveredId, r.readId, r.readAt);
      });
    },

    loadReceipts() {
      return (selectReceipts.all() as { conv_id: number; user_id: string; delivered_id: number; read_id: number; read_at: number | null }[])
        .map((r) => ({ convId: r.conv_id, userId: r.user_id, deliveredId: r.delivered_id, readId: r.read_id, readAt: r.read_at }));
    },

    clearCacheKeepUnsent() {
      transaction(() => {
        db.exec('DELETE FROM messages; DELETE FROM conv_state; DELETE FROM conv_receipts; DELETE FROM message_reacts');
      });
    },

    conversations() {
      return listConversations({ db, key, log });
    },

    messages(user, req) {
      return listMessages({ db, key, log }, user, req);
    },

    search(query, signal) {
      return searchMessages({ db, key, log }, query, signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal);
    },

    mediaInfo(mediaId) {
      const stored = selectMessageMedia.get(mediaId) as AttachmentRow | undefined;
      if (stored) {
        try {
          const att = StoredAttachment.parse(JSON.parse(open(key, stored.attachment_enc, aad.messageAttachment(stored.conv_id, stored.server_id))));
          if (att.mediaId !== mediaId) throw new Error('media id mismatch');
          return att;
        } catch {
          log.warn('db.row_unreadable', { table: 'messages', convId: stored.conv_id, serverId: stored.server_id });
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
