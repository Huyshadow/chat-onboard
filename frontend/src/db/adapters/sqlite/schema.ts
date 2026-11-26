import type { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 6;

export class SchemaError extends Error {
  override name = 'SchemaError';
  constructor(readonly kind: 'newer') {
    super(`database schema is ${kind}`);
  }
}

const DDL = `
CREATE TABLE messages (conv_id INTEGER NOT NULL, server_id INTEGER NOT NULL, server_msg_id TEXT NOT NULL, sender TEXT NOT NULL,
  body_enc BLOB NOT NULL, ts REAL NOT NULL, attachment_enc BLOB, media_id TEXT, client_msg_id TEXT, PRIMARY KEY (conv_id, server_id)) WITHOUT ROWID;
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
CREATE INDEX messages_search_order ON messages (ts DESC, conv_id DESC, server_id DESC);
`;

const V4_DDL = `
ALTER TABLE conv_state ADD COLUMN event_cursor INTEGER NOT NULL DEFAULT 0;
CREATE TABLE conversations (conv_id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('direct', 'group')),
  title_enc BLOB, peer_user TEXT, peer_name_enc BLOB, member_count INTEGER NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE reacts (react_id TEXT PRIMARY KEY, react_key TEXT NOT NULL, renderer TEXT NOT NULL,
  static_path TEXT NOT NULL, animation_path TEXT, sha256 TEXT NOT NULL);
`;

// Multi-react: one row per member per react, counted by taps. A row with an empty react_key and count 0 marks
// "this member cleared at rev", so an older add that arrives late does not come back. v4 and v5 never shipped
// apart, so v4 no longer adds the shared-frame columns that v5 used to drop again.
const V5_DDL = `
ALTER TABLE messages ADD COLUMN reaction_rev INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN reacts_base_rev INTEGER NOT NULL DEFAULT 0;
CREATE TABLE message_reacts (conv_id INTEGER NOT NULL, seq INTEGER NOT NULL, user_id TEXT NOT NULL, react_key TEXT NOT NULL,
  count INTEGER NOT NULL, rev INTEGER NOT NULL, CHECK ((react_key = '') = (count = 0)), CHECK (count >= 0),
  PRIMARY KEY (conv_id, seq, user_id, react_key)) WITHOUT ROWID;
CREATE TABLE members (conv_id INTEGER NOT NULL, user_id TEXT NOT NULL, name_enc BLOB NOT NULL, PRIMARY KEY (conv_id, user_id)) WITHOUT ROWID;
`;

// The newest reaction revision the receiver has played. Reactions already stored count as played, so an upgrade
// never plays old reactions.
const V6_DDL = `
ALTER TABLE messages ADD COLUMN reaction_played_rev INTEGER NOT NULL DEFAULT 0;
UPDATE messages SET reaction_played_rev = reaction_rev;
`;

export function applySchema(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  const version = row?.user_version ?? 0;
  if (version > SCHEMA_VERSION) throw new SchemaError('newer');
  if (version === SCHEMA_VERSION) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (version < 1) db.exec(DDL);
    if (version < 2) db.exec(V2_DDL);
    if (version < 3) db.exec('DROP TABLE draft_tombstones; DROP TABLE draft_migration');
    if (version < 4) db.exec(V4_DDL);
    if (version < 5) db.exec(V5_DDL);
    if (version < 6) db.exec(V6_DDL);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
