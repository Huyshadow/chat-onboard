import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { aad } from '../crypto/aad';
import type { Logger } from '@platform/logger';
import type { ChatMessage, ChatSearchHit, Conversation } from '@shared/ipc/channels/chat';
import {
  type ChatSnapshot,
  ConvMeta,
  OutboxAttachment,
  StoredAttachment,
  UnsentRow as UnsentRowSchema,
  type StoredMessage,
  type UnsentRow,
  type WriteOp,
} from '@shared/ipc/dal';
import { IpcError } from '@shared/ipc/errors';
import type { ReceiptRow, SyncPage } from '@shared/domain/chat-domain';
import { MAX_DAL_CONVS, MAX_DAL_UNSENT } from '@shared/limits';
import { open, seal } from '../crypto/crypto';
import { createDraftStore, createSentDraftDrop } from './drafts';
import { searchMessages } from './message-search';
import { listConversations, listMessages } from './queries';
import { createReactRows } from './react-rows';
import { createReactionStore, type SqliteReactionStore } from './reactions';
import { applySchema } from './schema';

export interface ChatDatabase {
  claimWriter(): number;
  withWriterEpoch<T>(epoch: number, work: () => T): T;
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
  /**
   * v1 ERD: messages, `synced_id` and `pts` in ONE transaction; none changes if any write throws. Reactions are not in it:
   * they come from the react log (`reactions.applyReactLog`).
   */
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
  /** F9: deletes every sent row, conv_state, conv_receipts and the reaction rows; keeps my unsent rows, drafts and the account row. */
  clearCacheKeepUnsent(): void;
  /** Schema v8 (spec §6.2): my unsent rows are `messages` rows. All ops in ONE transaction; a sent row never goes back. */
  writeBatch(ops: WriteOp[]): void;
  /** My rows that are not sent, ordered by client_msg_id (shorter first, then by text: decimal ids from the clock). */
  loadUnsent(): UnsentRow[];
  /** The highest client_msg_id of my rows from `device` (default: this file's device), sent or not; '' when none. */
  maxClientMsgId(device?: string): string;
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

interface UnsentDbRow {
  client_msg_id: string;
  conv_id: number;
  body_enc: Uint8Array;
  ts: number;
  status: string;
  attempts: number;
  attachment_enc: Uint8Array | null;
}

interface AttachmentRow {
  conv_id: number;
  server_id: number;
  attachment_enc: Uint8Array;
}

function verifyCanary(db: DatabaseSync, key: Buffer): void {
  const row = db.prepare('SELECT v FROM file_meta WHERE k = ?').get(CANARY_KEY) as { v: string } | undefined;
  if (!row) {
    const sealed = db.prepare("SELECT conv_id, server_id, sender, ts, server_msg_id, body_enc FROM messages WHERE status = 'sent' LIMIT 1").get() as
      | { conv_id: number; server_id: number; sender: string; ts: number; server_msg_id: string; body_enc: Uint8Array }
      | undefined;
    const queued = sealed
      ? undefined
      : (db.prepare("SELECT sender, sender_device_id, client_msg_id, conv_id, body_enc FROM messages WHERE status <> 'sent' LIMIT 1").get() as
          | { sender: string; sender_device_id: string; client_msg_id: string; conv_id: number; body_enc: Uint8Array }
          | undefined);
    try {
      if (sealed) open(key, sealed.body_enc, aad.message({ convId: sealed.conv_id, serverId: sealed.server_id, sender: sealed.sender, ts: sealed.ts, serverMsgId: sealed.server_msg_id }));
      else if (queued) open(key, queued.body_enc, aad.unsent({ sender: queued.sender, senderDeviceId: queued.sender_device_id, clientMsgId: queued.client_msg_id, convId: queued.conv_id }));
    } catch {
      throw new KeyMismatchError();
    }
    db.prepare('INSERT INTO file_meta (k, v) VALUES (?, ?)').run(CANARY_KEY, seal(key, CANARY_TEXT, CANARY_AAD).toString('base64'));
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
    if (db.prepare("SELECT 1 FROM file_meta WHERE k = 'migrating'").get()) throw new InterruptedImportError();
  } catch (err) {
    db.close();
    throw err;
  }

  const insertMessage = db.prepare(
    // A re-sent copy is ignored whole (same key, or same conv_id/server_id). A new row starts at the chat's react cursor: every log row
    // up to it has been folded into message_reacts already (whether or not this row existed), so `seq <= reaction_rev` stays exact.
    `INSERT OR IGNORE INTO messages (conv_id, server_id, server_msg_id, sender, sender_device_id, client_msg_id, status, body_enc, ts, attachment_enc, media_id, reaction_rev)
     VALUES (?, ?, ?, ?, ?, ?, 'sent', ?, ?, ?, ?, COALESCE((SELECT react_last_seq FROM conv_state WHERE conv_id = ?), 0))`,
  );
  // v8: my unsent row (same key) is turned sent in place, sealed again as a sent message; a sent row is never touched.
  const selectStatusByKey = db.prepare('SELECT status FROM messages WHERE sender = ? AND sender_device_id = ? AND client_msg_id = ?');
  const selectByServer = db.prepare('SELECT 1 FROM messages WHERE conv_id = ? AND server_id = ?');
  const turnSent = db.prepare(
    `UPDATE messages SET conv_id = ?, server_id = ?, server_msg_id = ?, status = 'sent', body_enc = ?, ts = ?, attachment_enc = ?, media_id = ?,
       reaction_rev = COALESCE((SELECT react_last_seq FROM conv_state WHERE conv_id = ?), 0)
     WHERE sender = ? AND sender_device_id = ? AND client_msg_id = ? AND status <> 'sent'`,
  );
  const upsertUnsent = db.prepare(
    `INSERT INTO messages (conv_id, sender, sender_device_id, client_msg_id, status, attempts, body_enc, ts, attachment_enc, media_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (sender, sender_device_id, client_msg_id) DO UPDATE SET conv_id = excluded.conv_id, status = excluded.status, body_enc = excluded.body_enc,
       ts = excluded.ts, attachment_enc = excluded.attachment_enc, media_id = excluded.media_id WHERE status <> 'sent'`,
  );
  const setUnsentStatus = db.prepare("UPDATE messages SET status = ? WHERE sender = ? AND sender_device_id = ? AND client_msg_id = ? AND status <> 'sent'");
  const setUnsentAttempts = db.prepare("UPDATE messages SET attempts = ? WHERE sender = ? AND sender_device_id = ? AND client_msg_id = ? AND status <> 'sent'");
  const deleteUnsent = db.prepare("DELETE FROM messages WHERE sender = ? AND sender_device_id = ? AND client_msg_id = ? AND status <> 'sent'");
  const selectUnsent = db.prepare(
    `SELECT client_msg_id, conv_id, body_enc, ts, status, attempts, attachment_enc FROM messages
     WHERE status <> 'sent' AND sender = ? AND sender_device_id = ? ORDER BY length(client_msg_id), client_msg_id LIMIT ?`,
  );
  const selectMaxClientMsgId = db.prepare(
    "SELECT client_msg_id FROM messages WHERE sender = ? AND sender_device_id = ? AND client_msg_id NOT LIKE '~%' ORDER BY length(client_msg_id) DESC, client_msg_id DESC LIMIT 1",
  );
  // The window's view columns only go up: a snapshot captured before an applyUpdates landed must not undo it.
  // applyUpdates: a stored message raises the view head; a READ of mine raises my own conv_receipts row (spec G6: the
  // unread count is recomputed in the same transaction as every apply).
  const raiseHead = db.prepare(
    'INSERT INTO conv_state (conv_id, cursor, last_seq) VALUES (?, ?, ?) ON CONFLICT (conv_id) DO UPDATE SET cursor = MAX(cursor, excluded.cursor), last_seq = MAX(last_seq, excluded.last_seq)',
  );
  // G5: a recalled message keeps its row, without its body and attachment (as the server keeps it), marked recalled.
  const selectForRecall = db.prepare('SELECT sender, server_msg_id, ts FROM messages WHERE conv_id = ? AND server_id = ?');
  const blankMessage = db.prepare('UPDATE messages SET body_enc = ?, attachment_enc = NULL, media_id = NULL, recalled = 1 WHERE conv_id = ? AND server_id = ?');
  // G6: unread is the exact count of the others' messages above my read id; a recalled one is not counted (G5).
  const recountUnread = db.prepare(
    `UPDATE conv_state SET unread = (SELECT COUNT(*) FROM messages m WHERE m.conv_id = conv_state.conv_id AND m.server_id >
         COALESCE((SELECT r.read_id FROM conv_receipts r WHERE r.conv_id = conv_state.conv_id AND r.user_id = ?), 0)
       AND m.sender <> ? AND m.recalled = 0) WHERE conv_id = ?`,
  );
  // My read id is my own conv_receipts row (v9): there is no read_seq column any more.
  const selectMyRead = db.prepare('SELECT read_id FROM conv_receipts WHERE conv_id = ? AND user_id = ?');
  // too_far (D2): a conversation whose head moved past my synced_id loses its sent rows and their reactions.
  const selectSyncedOf = db.prepare('SELECT synced_id FROM conv_state WHERE conv_id = ?');
  // A head with no messages (a chat made, nothing said yet) is still a chat of mine, so its row exists whatever its head.
  const ensureConv = db.prepare('INSERT OR IGNORE INTO conv_state (conv_id) VALUES (?)');
  const deleteMessagesOf = db.prepare("DELETE FROM messages WHERE conv_id = ? AND status = 'sent'");
  const resetToHead = db.prepare(
    `INSERT INTO conv_state (conv_id, synced_id, history_from, cursor, last_seq) VALUES (?, ?, NULL, ?, ?) ON CONFLICT (conv_id) DO UPDATE SET
       synced_id = MAX(synced_id, excluded.synced_id), history_from = NULL, cursor = excluded.cursor, last_seq = excluded.last_seq,
       react_last_seq = 0`,
  );
  // The log wrote who entries (other members' taps) for a message before it was stored; only my own messages keep them. The chat list's
  // pointer (conv_last_react) follows the stored messages of mine: see react-rows.ts.
  const reacts = createReactRows(db, account.userId);
  // History (G7) only lowers history_from (0: nothing older is left); it never touches synced_id or pts.
  const lowerHistoryFrom = db.prepare(
    `INSERT INTO conv_state (conv_id, history_from) VALUES (?, ?) ON CONFLICT (conv_id) DO UPDATE SET
       history_from = CASE WHEN history_from IS NULL THEN excluded.history_from ELSE MIN(history_from, excluded.history_from) END`,
  );
  const selectHistoryFrom = db.prepare('SELECT history_from FROM conv_state WHERE conv_id = ?');
  const selectConvs = db.prepare(
    `SELECT c.conv_id, c.cursor, c.last_seq, COALESCE(r.read_id, 0) AS read_seq FROM conv_state c
     LEFT JOIN conv_receipts r ON r.conv_id = c.conv_id AND r.user_id = ? ORDER BY c.conv_id LIMIT ?`,
  );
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
  const selectEpoch = db.prepare('SELECT writer_epoch FROM account_store WHERE user_id = ?');
  const incrementEpoch = db.prepare(
    'INSERT INTO account_store (user_id, device_id, pts, writer_epoch) VALUES (?, ?, 0, 1) ON CONFLICT (user_id) DO UPDATE SET writer_epoch = writer_epoch + 1 RETURNING writer_epoch',
  );
  let writerEpoch: number | undefined;
  const raiseSynced = db.prepare(
    'INSERT INTO conv_state (conv_id, synced_id) VALUES (?, ?) ON CONFLICT (conv_id) DO UPDATE SET synced_id = MAX(synced_id, excluded.synced_id)',
  );
  const selectSynced = db.prepare('SELECT conv_id, synced_id FROM conv_state WHERE synced_id > 0 ORDER BY conv_id LIMIT ?');
  const upsertReceipt = db.prepare(
    `INSERT INTO conv_receipts (conv_id, user_id, delivered_id, read_id, read_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (conv_id, user_id) DO UPDATE SET
       delivered_id = MAX(delivered_id, excluded.delivered_id, excluded.read_id),
       read_at = CASE WHEN excluded.read_id > read_id THEN COALESCE(excluded.read_at, read_at) ELSE read_at END,
       read_id = MAX(read_id, excluded.read_id)`,
  );
  const selectReceipts = db.prepare('SELECT conv_id, user_id, delivered_id, read_id, read_at FROM conv_receipts ORDER BY conv_id, user_id');
  const selectMessageMedia = db.prepare(
    "SELECT conv_id, server_id, attachment_enc FROM messages WHERE media_id = ? AND status = 'sent' AND attachment_enc IS NOT NULL LIMIT 1",
  );
  const selectUnsentMedia = db.prepare(
    "SELECT sender, sender_device_id, client_msg_id, attachment_enc FROM messages WHERE media_id = ? AND status <> 'sent' AND attachment_enc IS NOT NULL LIMIT 1",
  );

  function transaction<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (writerEpoch !== undefined) {
        const row = selectEpoch.get(account.userId) as { writer_epoch: number } | undefined;
        if (row?.writer_epoch !== writerEpoch) throw new IpcError('E_FENCED', 'This engine no longer owns database writes');
      }
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * The row's key (v1 ERD). Absent device: my message is this device's, another sender's ''. Absent client_msg_id (a
   * wire message that did not carry it): '~conv:server_id', unique like (conv_id, server_id) and never a clock id.
   */
  function keyOf(m: StoredMessage): [string, string, string] {
    return [m.sender, m.senderDeviceId ?? (m.sender === account.userId ? account.deviceId : ''), m.clientMsgId ?? `~${m.convId}:${m.serverId}`];
  }

  /**
   * Stores a sent message. My unsent row with the same key turns sent in place (server_id set, sealed again as a sent
   * message): never a second row. A row already sent is kept as it is (first write wins, server_id never changes).
   * Returns 1 when a row was stored or turned sent.
   */
  function storeMessage(m: StoredMessage): number {
    const k = keyOf(m);
    const body = seal(key, m.body, aad.message(m));
    const attachment = m.attachment ? seal(key, JSON.stringify(m.attachment), aad.messageAttachment(m.convId, m.serverId)) : null;
    const status = (selectStatusByKey.get(...k) as { status: string } | undefined)?.status;
    if (status === 'sent') return 0;
    if (status !== undefined) {
      // The message is stored already under another key (a copy whose client_msg_id the wire did not carry): the unsent
      // row is that message, so it goes rather than becoming a second copy.
      if (selectByServer.get(m.convId, m.serverId)) {
        deleteUnsent.run(...k);
        return 0;
      }
      turnSent.run(m.convId, m.serverId, m.serverMsgId, body, m.ts, attachment, m.attachment?.mediaId ?? null, m.convId, ...k);
      reacts.follow(m.convId, m.serverId);
      return 1;
    }
    const params: SQLInputValue[] = [m.convId, m.serverId, m.serverMsgId, ...k, body, m.ts, attachment, m.attachment?.mediaId ?? null, m.convId];
    const stored = Number(insertMessage.run(...params).changes);
    // The log wrote who entries for this message while it was unknown; on my own message they may now lead the chat.
    if (stored > 0 && m.sender === account.userId) reacts.follow(m.convId, m.serverId);
    return stored;
  }

  /** My key for one of my unsent rows. */
  const myKey = (clientMsgId: string): [string, string, string] => [account.userId, account.deviceId, clientMsgId];

  const dropSentDraft = createSentDraftDrop(db, key);
  function saveUnsent(row: UnsentRow): void {
    const k = { sender: account.userId, senderDeviceId: account.deviceId, clientMsgId: row.clientMsgId };
    const params: SQLInputValue[] = [
      row.convId, ...myKey(row.clientMsgId), row.status, row.attempts,
      seal(key, row.body, aad.unsent({ ...k, convId: row.convId })),
      row.ts,
      row.attachment ? seal(key, JSON.stringify(row.attachment), aad.unsentAttachment(k)) : null,
      row.attachment?.mediaId ?? null,
    ];
    const isNew = selectStatusByKey.get(...myKey(row.clientMsgId)) === undefined;
    upsertUnsent.run(...params);
    if (isNew) dropSentDraft(row.convId, row.body);
  }

  function writeBatch(ops: WriteOp[]): void {
    transaction(() => {
      const touched = new Set<number>();
      for (const o of ops) {
        switch (o.op) {
          case 'saveUnsent': saveUnsent(o.row); break;
          case 'setStatus': setUnsentStatus.run(o.status, ...myKey(o.clientMsgId)); break;
          case 'setAttempts': setUnsentAttempts.run(o.attempts, ...myKey(o.clientMsgId)); break;
          case 'deleteUnsent': deleteUnsent.run(...myKey(o.clientMsgId)); break;
          case 'receipts':
            for (const r of o.rows) {
              putReceipt(r);
              if (r.userId === account.userId) touched.add(r.convId);
            }
            break;
          case 'markSent': {
            // The ACKed row is written sent even if its own save was lost; the view head covers it (as applyUpdates does).
            const m = { ...o.message, sender: account.userId, senderDeviceId: o.message.senderDeviceId ?? account.deviceId };
            if (storeMessage(m) === 0) break;
            raiseHead.run(m.convId, m.serverId, m.serverId);
            touched.add(m.convId);
            break;
          }
        }
      }
      for (const convId of touched) recount(convId);
    });
  }

  function writeState(snapshot: ChatSnapshot): void {
    for (const meta of snapshot.convs) putConv(meta);
  }

  function putConv(meta: ConvMeta): void {
    const before = (selectMyRead.get(meta.convId, account.userId) as { read_id: number } | undefined)?.read_id;
    raiseHead.run(meta.convId, meta.cursor, meta.lastSeq);
    if (meta.readSeq > 0) putReceipt({ convId: meta.convId, userId: account.userId, deliveredId: meta.readSeq, readId: meta.readSeq, readAt: null });
    // Marking read raises my read_id: unread is recounted in the same transaction (G6).
    if (before === undefined || meta.readSeq > before) recount(meta.convId);
  }

  function recount(convId: number): void {
    recountUnread.run(account.userId, account.userId, convId);
  }

  /** One conv_receipts row: delivered, read and read_at only go up, and a read implies delivered. */
  function putReceipt(r: ReceiptRow): void {
    upsertReceipt.run(r.convId, r.userId, Math.max(r.deliveredId, r.readId), r.readId, r.readAt);
  }

  /** too_far (D2): clears only the conversations whose head moved past my synced_id; my read id for all of them. */
  function takeHeads(heads: NonNullable<SyncPage['heads']>, touched: Set<number>): void {
    for (const h of heads) {
      ensureConv.run(h.convId);
      const synced = (selectSyncedOf.get(h.convId) as { synced_id: number } | undefined)?.synced_id ?? 0;
      if (h.lastServerId > synced) {
        deleteMessagesOf.run(h.convId);
        reacts.dropChat(h.convId);
        resetToHead.run(h.convId, h.lastServerId, h.lastServerId, h.lastServerId);
      }
      putReceipt({ convId: h.convId, userId: account.userId, deliveredId: h.readId, readId: h.readId, readAt: null });
      touched.add(h.convId);
    }
  }

  function applyUpdates(page: SyncPage): void {
    // pts and synced_id go first: a throw from any later write must roll all of it back, and the tests rely on that order.
    return transaction(() => {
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
        if (readId > 0) putReceipt({ convId, userId: account.userId, deliveredId: readId, readId, readAt: null });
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
    reacts.recalled(convId, serverId);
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
    claimWriter() {
      return transaction(() => (incrementEpoch.get(account.userId, account.deviceId) as { writer_epoch: number }).writer_epoch);
    },
    withWriterEpoch(epoch, work) {
      const previous = writerEpoch;
      writerEpoch = epoch;
      try { return work(); }
      finally { writerEpoch = previous; }
    },
    ...createDraftStore(db, key, transaction),
    reactions: createReactionStore(db, key, log, transaction, account.userId),
    load() {
      const convs: ConvMeta[] = [];
      let badConvs = 0;
      const convRows = selectConvs.all(account.userId, MAX_DAL_CONVS + 1) as unknown as ConvRow[];
      if (convRows.length > MAX_DAL_CONVS) log.warn('db.load_capped', { table: 'conv_state', cap: MAX_DAL_CONVS });
      for (const r of convRows.slice(0, MAX_DAL_CONVS)) {
        const parsed = ConvMeta.safeParse({ convId: r.conv_id, cursor: r.cursor, lastSeq: r.last_seq, readSeq: r.read_seq });
        if (parsed.success) convs.push(parsed.data);
        else badConvs += 1;
      }
      if (badConvs > 0) log.warn('db.row_unreadable', { table: 'conv_state', skipped: badConvs });
      return { convs };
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
      transaction(() => upsertOffset.run(account.userId, account.deviceId, offsetMs));
    },

    loadSyncedIds() {
      return new Map((selectSynced.all(MAX_DAL_CONVS) as { conv_id: number; synced_id: number }[]).map((r) => [r.conv_id, r.synced_id]));
    },

    saveReceipts(rows) {
      transaction(() => {
        for (const r of rows) {
          putReceipt(r);
          if (r.userId === account.userId) recount(r.convId);
        }
      });
    },

    loadReceipts() {
      return (selectReceipts.all() as { conv_id: number; user_id: string; delivered_id: number; read_id: number; read_at: number | null }[])
        .map((r) => ({ convId: r.conv_id, userId: r.user_id, deliveredId: r.delivered_id, readId: r.read_id, readAt: r.read_at }));
    },

    clearCacheKeepUnsent() {
      transaction(() => {
        // F9: only sent rows go; my unsent rows wait for the send queue.
        db.exec("DELETE FROM messages WHERE status = 'sent'; DELETE FROM conv_state; DELETE FROM conv_receipts; DELETE FROM message_reacts; DELETE FROM conv_last_react");
      });
    },

    writeBatch,

    loadUnsent() {
      const rows: UnsentRow[] = [];
      let skipped = 0;
      let firstSkipped: string | undefined;
      const found = selectUnsent.all(account.userId, account.deviceId, MAX_DAL_UNSENT + 1) as unknown as UnsentDbRow[];
      if (found.length > MAX_DAL_UNSENT) log.warn('db.load_capped', { table: 'messages', cap: MAX_DAL_UNSENT });
      for (const r of found.slice(0, MAX_DAL_UNSENT)) {
        const k = { sender: account.userId, senderDeviceId: account.deviceId, clientMsgId: r.client_msg_id };
        try {
          const candidate: Record<string, unknown> = {
            clientMsgId: r.client_msg_id, convId: r.conv_id, body: open(key, r.body_enc, aad.unsent({ ...k, convId: r.conv_id })), ts: r.ts, status: r.status, attempts: r.attempts,
          };
          if (r.attachment_enc) candidate['attachment'] = JSON.parse(open(key, r.attachment_enc, aad.unsentAttachment(k)));
          rows.push(UnsentRowSchema.parse(candidate));
        } catch {
          skipped += 1;
          firstSkipped ??= r.client_msg_id;
        }
      }
      if (skipped > 0) log.warn('db.row_unreadable', { table: 'messages', clientMsgId: firstSkipped, skipped });
      return rows;
    },

    maxClientMsgId(device = account.deviceId) {
      return (selectMaxClientMsgId.get(account.userId, device) as { client_msg_id: string } | undefined)?.client_msg_id ?? '';
    },

    conversations() {
      return listConversations({ db, key, log }, account.userId);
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
      const queued = selectUnsentMedia.get(mediaId) as { sender: string; sender_device_id: string; client_msg_id: string; attachment_enc: Uint8Array } | undefined;
      if (!queued) return null;
      try {
        const k = { sender: queued.sender, senderDeviceId: queued.sender_device_id, clientMsgId: queued.client_msg_id };
        const att = OutboxAttachment.parse(JSON.parse(open(key, queued.attachment_enc, aad.unsentAttachment(k))));
        if (att.mediaId !== mediaId || !att.sha256) return null;
        return { mediaId: att.mediaId, name: att.name, size: att.size, mime: att.mime, sha256: att.sha256 };
      } catch {
        log.warn('db.row_unreadable', { table: 'messages', clientMsgId: queued.client_msg_id });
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
