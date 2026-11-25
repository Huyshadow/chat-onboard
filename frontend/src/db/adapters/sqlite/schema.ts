import type { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 6;

export class SchemaError extends Error {
  override name = 'SchemaError';
  constructor(readonly kind: 'newer') {
    super(`database schema is ${kind}`);
  }
}

// One schema, no upgrade steps: chat.db is a cache of the server, so a file from an older version is wiped and
// created again (unsent rows in it are lost too). Change the DDL in place and bump SCHEMA_VERSION.
//
// Multi-react: one row per member per react, counted by taps. A row with an empty react_key and count 0 marks
// "this member cleared at rev", so an older add that arrives late does not come back.
//
// v2 sync (Snowflake server_id + per-device queue): server_id orders messages only and is NULL until the server has
// one. One sync_cursor row per stream ('msgs' = messages + reacts): last_action_id = max saved, verify_list = the not
// yet verified action_ids as JSON ranges, whose first id is the ack point PULL starts from. meta.engine_epoch: +1 per
// Engine start. seq and conv_state stay until the code stops reading them.
const DDL = `
CREATE TABLE messages (conv_id INTEGER NOT NULL, seq INTEGER NOT NULL, server_msg_id TEXT NOT NULL, sender TEXT NOT NULL,
  body_enc BLOB NOT NULL, ts REAL NOT NULL, attachment_enc BLOB, media_id TEXT, client_msg_id TEXT,
  reaction_rev INTEGER NOT NULL DEFAULT 0, reacts_base_rev INTEGER NOT NULL DEFAULT 0, server_id INTEGER,
  PRIMARY KEY (conv_id, seq)) WITHOUT ROWID;
CREATE INDEX messages_media ON messages (media_id) WHERE media_id IS NOT NULL;
CREATE INDEX messages_search_order ON messages (ts DESC, conv_id DESC, seq DESC);
CREATE UNIQUE INDEX messages_server_id ON messages (conv_id, server_id) WHERE server_id IS NOT NULL;
CREATE TABLE conv_state (conv_id INTEGER PRIMARY KEY, cursor INTEGER NOT NULL, last_seq INTEGER NOT NULL, read_seq INTEGER NOT NULL,
  event_cursor INTEGER NOT NULL DEFAULT 0);
CREATE TABLE outbox (client_msg_id TEXT PRIMARY KEY, conv_id INTEGER NOT NULL, body_enc BLOB NOT NULL, ts REAL NOT NULL,
  state TEXT NOT NULL, attachment_enc BLOB, media_id TEXT, position INTEGER NOT NULL);
CREATE TABLE ids (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE drafts (conv_id INTEGER PRIMARY KEY, text_enc BLOB NOT NULL);
CREATE TABLE conversations (conv_id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('direct', 'group')),
  title_enc BLOB, peer_user TEXT, peer_name_enc BLOB, member_count INTEGER NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE reacts (react_id TEXT PRIMARY KEY, react_key TEXT NOT NULL, renderer TEXT NOT NULL,
  static_path TEXT NOT NULL, animation_path TEXT, sha256 TEXT NOT NULL);
CREATE TABLE message_reacts (conv_id INTEGER NOT NULL, seq INTEGER NOT NULL, user_id TEXT NOT NULL, react_key TEXT NOT NULL,
  count INTEGER NOT NULL, rev INTEGER NOT NULL, CHECK ((react_key = '') = (count = 0)), CHECK (count >= 0),
  PRIMARY KEY (conv_id, seq, user_id, react_key)) WITHOUT ROWID;
CREATE TABLE members (conv_id INTEGER NOT NULL, user_id TEXT NOT NULL, name_enc BLOB NOT NULL, PRIMARY KEY (conv_id, user_id)) WITHOUT ROWID;
CREATE TABLE conv_receipts (conv_id INTEGER NOT NULL, user_id TEXT NOT NULL, delivered_id INTEGER NOT NULL DEFAULT 0,
  read_id INTEGER NOT NULL DEFAULT 0, read_at INTEGER, PRIMARY KEY (conv_id, user_id)) WITHOUT ROWID;
CREATE TABLE sync_cursor (stream TEXT PRIMARY KEY, last_action_id INTEGER NOT NULL CHECK (last_action_id >= 0),
  verify_list TEXT NOT NULL) WITHOUT ROWID;
INSERT INTO sync_cursor VALUES ('msgs', 0, '[]');
CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID;
`;

function dropAll(db: DatabaseSync): void {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
  for (const { name } of tables) db.exec(`DROP TABLE "${name.replaceAll('"', '""')}"`);
}

export function applySchema(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  const version = row?.user_version ?? 0;
  if (version > SCHEMA_VERSION) throw new SchemaError('newer');
  if (version === SCHEMA_VERSION) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    dropAll(db);
    db.exec(DDL);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
