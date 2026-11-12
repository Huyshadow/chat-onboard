import type { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 4;

export class SchemaError extends Error {
  override name = 'SchemaError';
  constructor(readonly kind: 'newer') {
    super(`database schema is ${kind}`);
  }
}

const DDL = `
CREATE TABLE messages (conv_id INTEGER NOT NULL, seq INTEGER NOT NULL, server_msg_id TEXT NOT NULL, sender TEXT NOT NULL,
  body_enc BLOB NOT NULL, ts REAL NOT NULL, attachment_enc BLOB, media_id TEXT, client_msg_id TEXT, PRIMARY KEY (conv_id, seq)) WITHOUT ROWID;
CREATE INDEX messages_media ON messages (media_id) WHERE media_id IS NOT NULL;
CREATE TABLE conv_state (conv_id INTEGER PRIMARY KEY, cursor INTEGER NOT NULL, last_seq INTEGER NOT NULL, read_seq INTEGER NOT NULL);
CREATE TABLE outbox (client_msg_id TEXT PRIMARY KEY, conv_id INTEGER NOT NULL, body_enc BLOB NOT NULL, ts REAL NOT NULL,
  state TEXT NOT NULL, attachment_enc BLOB, media_id TEXT, position INTEGER NOT NULL);
CREATE TABLE ids (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

const V2_DDL = `
CREATE TABLE drafts (conv_id INTEGER PRIMARY KEY, text_enc BLOB NOT NULL);
CREATE TABLE draft_tombstones (conv_id INTEGER PRIMARY KEY);
CREATE TABLE draft_migration (id INTEGER PRIMARY KEY CHECK (id = 1), complete INTEGER NOT NULL CHECK (complete IN (0, 1)));
CREATE INDEX messages_search_order ON messages (ts DESC, conv_id DESC, seq DESC);
`;

// v4 client-first tables. Acked ids must match ackedLocalId() in @shared/domain/chat-events.
const V4_TABLES = `
CREATE TABLE conversations (conv_id INTEGER PRIMARY KEY, kind TEXT, title TEXT, last_msg_seq INTEGER NOT NULL, updated_at REAL);
CREATE TABLE messages_v4 (local_id TEXT PRIMARY KEY, conv_id INTEGER NOT NULL, message_seq INTEGER, server_msg_id TEXT,
  sender_user_id TEXT NOT NULL, sender_device_id TEXT, client_msg_id TEXT, request_key TEXT, body_enc BLOB NOT NULL,
  attachment_enc BLOB, media_id TEXT, state TEXT NOT NULL CHECK (state IN ('pending', 'acked')), created_at REAL NOT NULL) WITHOUT ROWID;
INSERT INTO messages_v4 (local_id, conv_id, message_seq, server_msg_id, sender_user_id, body_enc, attachment_enc, media_id, client_msg_id, state, created_at)
  SELECT 'm:' || conv_id || ':' || seq, conv_id, seq, server_msg_id, sender, body_enc, attachment_enc, media_id, client_msg_id, 'acked', ts FROM messages;
`;
const V4_PENDING = `
INSERT INTO messages_v4 (local_id, conv_id, sender_user_id, client_msg_id, body_enc, attachment_enc, media_id, state, created_at)
  SELECT client_msg_id, conv_id, :user, client_msg_id, body_enc, attachment_enc, media_id, 'pending', ts FROM outbox`;
const V4_OUTBOX = `
CREATE TABLE client_outbox (op_id TEXT PRIMARY KEY, conv_id INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('send', 'react_set', 'react_unset')),
  body_enc BLOB NOT NULL, attachment_enc BLOB, media_id TEXT, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at REAL, position INTEGER NOT NULL, ts REAL NOT NULL);
INSERT INTO client_outbox (op_id, conv_id, kind, body_enc, attachment_enc, media_id, state, position, ts)
  SELECT client_msg_id, conv_id, 'send', body_enc, attachment_enc, media_id, state, position, ts FROM outbox;
DROP TABLE outbox;
DROP TABLE messages;
ALTER TABLE messages_v4 RENAME TO messages;
INSERT INTO conversations (conv_id, last_msg_seq, updated_at)
  SELECT c.conv_id, c.last_seq, (SELECT MAX(created_at) FROM messages m WHERE m.conv_id = c.conv_id AND m.state = 'acked') FROM conv_state c;
INSERT OR IGNORE INTO conversations (conv_id, last_msg_seq, updated_at) SELECT DISTINCT conv_id, 0, NULL FROM messages;
CREATE TABLE read_state (conv_id INTEGER NOT NULL, user_id TEXT NOT NULL, last_read_seq INTEGER NOT NULL, PRIMARY KEY (conv_id, user_id)) WITHOUT ROWID;
`;
const V4_READ_STATE = 'INSERT INTO read_state (conv_id, user_id, last_read_seq) SELECT conv_id, :user, read_seq FROM conv_state';
const V4_EMPTY = `
CREATE TABLE conversation_members (conv_id INTEGER NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (conv_id, user_id)) WITHOUT ROWID;
CREATE TABLE message_reactions (conv_id INTEGER NOT NULL, message_seq INTEGER NOT NULL, user_id TEXT NOT NULL, react_key TEXT NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY (conv_id, message_seq, user_id, react_key)) WITHOUT ROWID;
CREATE TABLE sync_cursors (conv_id INTEGER PRIMARY KEY, last_event_seq INTEGER NOT NULL);
CREATE TABLE user_sync_cursor (user_id TEXT PRIMARY KEY, last_user_event_seq INTEGER NOT NULL);
`;
const V4_INDEXES = `
CREATE INDEX conversations_updated ON conversations (updated_at DESC);
CREATE UNIQUE INDEX messages_conv_seq ON messages (conv_id, message_seq) WHERE message_seq IS NOT NULL;
CREATE UNIQUE INDEX messages_server_id ON messages (server_msg_id) WHERE server_msg_id IS NOT NULL;
CREATE UNIQUE INDEX messages_sender_client ON messages (sender_user_id, sender_device_id, client_msg_id) WHERE sender_device_id IS NOT NULL AND client_msg_id IS NOT NULL;
CREATE UNIQUE INDEX messages_request_key ON messages (request_key) WHERE request_key IS NOT NULL;
CREATE INDEX messages_pending ON messages (conv_id, created_at) WHERE message_seq IS NULL;
CREATE INDEX messages_media ON messages (media_id) WHERE media_id IS NOT NULL;
CREATE INDEX messages_search_order ON messages (created_at DESC, conv_id DESC, message_seq DESC);
CREATE INDEX client_outbox_due ON client_outbox (state, next_retry_at);
`;

const isStringPairs = (v: unknown): v is [string, string][] =>
  Array.isArray(v) && v.every((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === 'string' && typeof p[1] === 'string');

/** Carries v3 ids.recentRequests onto message rows; the ids row itself stays. Malformed JSON skips the backfill. */
function backfillRequestKeys(db: DatabaseSync): void {
  const row = db.prepare("SELECT v FROM ids WHERE k = 'recentRequests'").get() as { v: string } | undefined;
  if (!row) return;
  let pairs: unknown;
  try {
    pairs = JSON.parse(row.v);
  } catch {
    return;
  }
  if (!isStringPairs(pairs)) return;
  const update = db.prepare(
    "UPDATE messages SET request_key = ? WHERE local_id = (SELECT local_id FROM messages WHERE client_msg_id = ? ORDER BY state = 'acked' DESC, local_id LIMIT 1)",
  );
  for (const [key, clientMsgId] of pairs) update.run(key, clientMsgId);
}

function migrateV4(db: DatabaseSync, user: string): void {
  db.exec(V4_TABLES);
  db.prepare(V4_PENDING).run({ user });
  db.exec(V4_OUTBOX);
  db.prepare(V4_READ_STATE).run({ user });
  db.exec(V4_EMPTY);
  backfillRequestKeys(db);
  db.exec(V4_INDEXES);
}

export function applySchema(db: DatabaseSync, user: string): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  const version = row?.user_version ?? 0;
  if (version > SCHEMA_VERSION) throw new SchemaError('newer');
  if (version === SCHEMA_VERSION) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (version < 1) db.exec(DDL);
    if (version < 2) db.exec(V2_DDL);
    if (version < 3) db.exec('DROP TABLE draft_tombstones; DROP TABLE draft_migration');
    if (version < 4) migrateV4(db, user);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
