import type { DatabaseSync } from 'node:sqlite';

/**
 * v14 drops `conv_state.synced_id`: pts alone tracks sync, DELIVERED/READ wait while a pts gap is open and otherwise go up
 * to the chat's last_msg_id (`last_seq`). The upgrade keeps the file; it only drops the column.
 * v13 (react log) keeps the data of a v12 file: `conv_state` gains `react_last_seq` (the seq of the last react log row this device applied
 * for the chat, 0 = from the start of the log). `messages.reaction_rev` is now the seq of the last log row applied to the message and
 * `message_reacts` is the sum of those rows, so a v12 file's revisions (per message counters) and its stored counts mean nothing in
 * the new log: the upgrade resets every `reaction_rev` and `reaction_played_rev` to 0, deletes `message_reacts` (replaying the log on top
 * of old counts would count twice) and marks every sent message `react_stale = 1`; the first pull of each chat refills them.
 * v12 (react SIGNAL + pull) takes reactions off the pts log. `messages` loses `reacts_base_rev`, `reaction_seen_rev` and
 * `reaction_other_rev` and gains `react_stale` (0 fresh, 1 stale, 2 stale and someone else reacted on my message: the badge);
 * `message_reacts` keeps one aggregate row per emoji (`user_id = ''`), one row per emoji of mine and, on my messages, the `who`
 * rows with `reacted_at`; `conv_state` loses `react_unread` and gains `last_react_sync_at` (the server's synced_at, ms).
 * v11 (v1/5) adds the receiver state of my messages (spec 6.6, G13, R8): `messages.reaction_seen_rev`, `reaction_other_rev` and
 * `conv_state.react_unread` (the reaction badge: my messages with `reaction_other_rev > reaction_seen_rev`), and keys `reacts` by react_key with the ERD's owner_id / name / rev / deleted and the `reacts_owner` index
 * ("My reacts"), and adds `react_uploads` (custom react uploads: uploading -> processing -> rejected; ready moves the
 * row into `reacts` in one transaction).
 * v10 (v1/4) keys `message_reacts` by server_id with no per-row rev: a message's reactions are one full set at
 * `messages.reaction_rev` (spec §8.8), replaced as a whole by a newer `react` update. `conv_state.event_cursor` is gone
 * (the MR-1 event log left with EVENT_SYNC).
 * v9 (v1/3) makes `conv_receipts` the only receipt store: `conv_state.read_seq` is gone, my read id is my own row there.
 * v8 was the v1 ERD with one `messages` table for sent and unsent rows (no `outbox`, no `ids`). Any older file is wiped
 * and rebuilt (no migration): the server is the source of truth and the client reloads through getDifference. Unsent
 * rows of an older file are lost (dev builds only).
 */
export const SCHEMA_VERSION = 14;

export class SchemaError extends Error {
  override name = 'SchemaError';
  constructor(readonly kind: 'newer') {
    super(`database schema is ${kind}`);
  }
}

// `conv_state` keeps the view-head columns (cursor, last_seq; last_seq is the chat's last_msg_id) beside history_from;
// all of them default so a row can start from either side.
// `account_store` is file scope: one row, the user and device this file belongs to, the last pts the client committed
// and the offset of the server clock from the device clock (HELLO_OK).
// `conv_receipts` holds what other members have delivered and read; my own row holds my read_id.
// `conv_state.unread` is G6's exact count (the others' messages above my read_id, recalled ones not counted), recounted in
// every transaction that changes the rows or my read_id; `messages.recalled` marks a recalled row (G5).
// `messages` (v8, spec §6.2) holds sent rows and my unsent ones: server_id and server_msg_id are NULL until the row is
// sent; the key is (sender, sender_device_id, client_msg_id), so my ACKed row is updated in place, never stored twice.
// A row from a sender whose client_msg_id the wire did not carry is keyed '~conv:server_id' (see database.ts).
// `file_meta` keeps the key canary, the interrupted-import marker and the react catalogue cursor (`reacts_rev`); it is not part of the ERD.
const DDL = `
CREATE TABLE account_store (user_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, pts INTEGER NOT NULL, server_offset INTEGER NOT NULL DEFAULT 0, writer_epoch INTEGER NOT NULL DEFAULT 0);
CREATE TABLE messages (conv_id INTEGER NOT NULL, server_id INTEGER NULL, server_msg_id TEXT NULL, sender TEXT NOT NULL,
  sender_device_id TEXT NOT NULL, client_msg_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('uploading','pending','failed','sent')), attempts INTEGER NOT NULL DEFAULT 0,
  body_enc BLOB NOT NULL, ts REAL NOT NULL, attachment_enc BLOB, media_id TEXT,
  reaction_rev INTEGER NOT NULL DEFAULT 0, reaction_played_rev INTEGER NOT NULL DEFAULT 0, react_stale INTEGER NOT NULL DEFAULT 0,
  recalled INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (sender, sender_device_id, client_msg_id), UNIQUE (conv_id, server_id)) WITHOUT ROWID;
CREATE INDEX messages_unsent ON messages (client_msg_id) WHERE status <> 'sent';
CREATE INDEX messages_media ON messages (media_id) WHERE media_id IS NOT NULL;
CREATE INDEX messages_search_order ON messages (ts DESC, conv_id DESC, server_id DESC);
CREATE TABLE conv_state (conv_id INTEGER PRIMARY KEY, history_from INTEGER,
  cursor INTEGER NOT NULL DEFAULT 0, last_seq INTEGER NOT NULL DEFAULT 0,
  unread INTEGER NOT NULL DEFAULT 0, last_react_sync_at REAL NULL, react_last_seq INTEGER NOT NULL DEFAULT 0);
CREATE INDEX conv_state_react_sync ON conv_state (last_react_sync_at);
CREATE TABLE conv_receipts (conv_id INTEGER NOT NULL, user_id TEXT NOT NULL, delivered_id INTEGER NOT NULL DEFAULT 0,
  read_id INTEGER NOT NULL DEFAULT 0, read_at REAL, PRIMARY KEY (conv_id, user_id)) WITHOUT ROWID;
CREATE TABLE file_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE drafts (conv_id INTEGER PRIMARY KEY, text_enc BLOB NOT NULL);
CREATE TABLE conversations (conv_id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('direct', 'group')),
  title_enc BLOB, peer_user TEXT, peer_name_enc BLOB, member_count INTEGER NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE reacts (react_key TEXT PRIMARY KEY, static_path TEXT, animation_path TEXT, owner_id TEXT, name TEXT NOT NULL,
  rev INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, renderer TEXT NOT NULL, sha256 TEXT NOT NULL, react_id TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX reacts_owner ON reacts (owner_id);
CREATE TABLE react_uploads (upload_id TEXT PRIMARY KEY, name TEXT NOT NULL, file_path TEXT, sha256 TEXT NOT NULL, replaces_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('uploading', 'processing', 'rejected')), error TEXT, created_at REAL NOT NULL) WITHOUT ROWID;
-- A message's reactions, the sum of its react log rows (v13): one aggregate row per emoji with user_id = '' (the total), one row per
-- emoji of mine with user_id = me, and on my messages one row per other member with its reacted_at. Log rows are folded in per
-- message in seq order; the seq of the last one is messages.reaction_rev.
CREATE TABLE message_reacts (conv_id INTEGER NOT NULL, server_id INTEGER NOT NULL, user_id TEXT NOT NULL, react_key TEXT NOT NULL,
  count INTEGER NOT NULL CHECK (count >= 1), reacted_at REAL NULL, PRIMARY KEY (conv_id, server_id, user_id, react_key)) WITHOUT ROWID;
CREATE INDEX message_reacts_at ON message_reacts (conv_id, reacted_at);
CREATE TABLE members (conv_id INTEGER NOT NULL, user_id TEXT NOT NULL, name_enc BLOB NOT NULL, PRIMARY KEY (conv_id, user_id)) WITHOUT ROWID;
`;

function dropEverything(db: DatabaseSync): void {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
  for (const { name } of tables) db.exec(`DROP TABLE "${name}"`);
}

/** Early v8 files already use the new message layout. Preserve their queued messages. */
function ensureWriterEpoch(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('account_store') WHERE name = 'writer_epoch'").get()) {
    db.exec('ALTER TABLE account_store ADD COLUMN writer_epoch INTEGER NOT NULL DEFAULT 0');
  }
}

export function applySchema(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  const version = row?.user_version ?? 0;
  if (version > SCHEMA_VERSION) throw new SchemaError('newer');
  if (version === 12 || version === 13) {
    // v12 -> v13 keeps the file (messages, outbox, drafts, receipts); only the reaction counts are redone from the log.
    // v13 -> v14 keeps it too and drops conv_state.synced_id.
    db.exec('BEGIN IMMEDIATE');
    try {
      ensureWriterEpoch(db);
      if (version === 12) {
        db.exec('ALTER TABLE conv_state ADD COLUMN react_last_seq INTEGER NOT NULL DEFAULT 0');
        db.exec('DELETE FROM message_reacts');
        db.exec('UPDATE messages SET reaction_rev = 0, reaction_played_rev = 0, react_stale = 1 WHERE server_id IS NOT NULL');
      }
      db.exec('ALTER TABLE conv_state DROP COLUMN synced_id');
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return;
  }
  if (version === SCHEMA_VERSION) {
    ensureWriterEpoch(db);
    return;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    // Any older version (0 < version < 12) is dropped whole; version 0 is a new, empty file.
    if (version > 0) dropEverything(db);
    db.exec(DDL);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
