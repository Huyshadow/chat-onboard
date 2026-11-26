import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { createDbRuntime } from '../../../src/db/runtime';
import { aad } from '../../../src/db/adapters/crypto/aad';
import { seal } from '../../../src/db/adapters/crypto/crypto';
import { createLogger } from '../../../src/platform/logger';

const log = createLogger([]);
const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })); });
// Literal shipped v2 schema: independent of the current upgrade implementation.
// Post-rename shaped; real pre-v7 DBs are wiped in Task 5.
const V2 = `
CREATE TABLE messages (conv_id INTEGER NOT NULL, server_id INTEGER NOT NULL, server_msg_id TEXT NOT NULL, sender TEXT NOT NULL, body_enc BLOB NOT NULL, ts REAL NOT NULL, attachment_enc BLOB, media_id TEXT, client_msg_id TEXT, PRIMARY KEY (conv_id, server_id)) WITHOUT ROWID;
CREATE INDEX messages_media ON messages (media_id) WHERE media_id IS NOT NULL;
CREATE TABLE conv_state (conv_id INTEGER PRIMARY KEY, cursor INTEGER NOT NULL, last_seq INTEGER NOT NULL, read_seq INTEGER NOT NULL);
CREATE TABLE outbox (client_msg_id TEXT PRIMARY KEY, conv_id INTEGER NOT NULL, body_enc BLOB NOT NULL, ts REAL NOT NULL, state TEXT NOT NULL, attachment_enc BLOB, media_id TEXT, position INTEGER NOT NULL);
CREATE TABLE ids (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE drafts (conv_id INTEGER PRIMARY KEY, text_enc BLOB NOT NULL);
CREATE TABLE draft_tombstones (conv_id INTEGER PRIMARY KEY);
CREATE TABLE draft_migration (id INTEGER PRIMARY KEY CHECK (id = 1), complete INTEGER NOT NULL CHECK (complete IN (0, 1)));
CREATE INDEX messages_search_order ON messages (ts DESC, conv_id DESC, server_id DESC);
PRAGMA user_version = 2;`;
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'chat-v2-')); dirs.push(dir);
  const file = join(dir, 'chat.db'); const key = randomBytes(32);
  const raw = new DatabaseSync(file); raw.exec(V2);
  raw.prepare('INSERT INTO messages VALUES (1,1,?,?,?,?,NULL,NULL,NULL)').run('s1', 'alice', seal(key, 'history secret', aad.message({ convId: 1, serverId: 1, sender: 'alice', ts: 100, serverMsgId: 's1' })), 100);
  raw.exec('INSERT INTO conv_state VALUES (1,1,1,0)');
  raw.prepare('INSERT INTO outbox VALUES (?,1,?,101,\'pending\',NULL,NULL,0)').run('c2', seal(key, 'queued secret', aad.outbox('c2', 1)));
  raw.prepare('INSERT INTO drafts VALUES (1,?)').run(seal(key, 'draft secret', aad.draft(1)));
  raw.prepare('INSERT INTO ids VALUES (?,?)').run('lastClientId', '42');
  raw.prepare('INSERT INTO ids VALUES (?,?)').run('recentRequests', JSON.stringify([['99999999-0000-4000-8000-000000000001', 'c2']]));
  raw.prepare('INSERT INTO ids VALUES (?,?)').run('canary', seal(key, 'deskflow-db-canary-v1', 'deskflow:canary').toString('base64'));
  raw.exec('INSERT INTO draft_tombstones VALUES (2); INSERT INTO draft_migration VALUES (1,1)');
  raw.close();
  return { file, key, open: () => openChatDatabase({ file, key, log }) };
}
describe('supported SQLite profile upgrades', () => {
  it('reopens encrypted v2 history, outbox, IDs and drafts through v6 without import tables', () => {
    const f = fixture();
    for (let i = 0; i < 2; i++) {
      const db = f.open();
      try {
        expect(db.messages('alice', { convId: 1, limit: 10 }).messages[0]).toMatchObject({ seq: 1, body: 'history secret' });
        expect(db.load()).toEqual({ convs: [{ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 }], outbox: [{ clientMsgId: 'c2', convId: 1, body: 'queued secret', ts: 101, state: 'pending' }], lastClientId: 42, recentRequests: [['99999999-0000-4000-8000-000000000001', 'c2']] });
        expect(db.loadDraft(1)).toEqual({ text: 'draft secret' });
      } finally { db.close(); }
    }
    const raw = new DatabaseSync(f.file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 6 });
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name)).toEqual(['conv_state', 'conversations', 'drafts', 'ids', 'members', 'message_reacts', 'messages', 'outbox', 'reacts']);
    } finally { raw.close(); }
  });
  it('reopens a real v3 profile as v6 with data intact and the new columns at their defaults', () => {
    const f = fixture();
    const v3 = new DatabaseSync(f.file);
    v3.exec('BEGIN; DROP TABLE draft_tombstones; DROP TABLE draft_migration; PRAGMA user_version = 3; COMMIT');
    v3.close();
    for (let i = 0; i < 2; i++) {
      const db = f.open();
      try {
        expect(db.messages('alice', { convId: 1, limit: 10 }).messages.map((m) => [m.seq, m.body, m.state])).toEqual([[1, 'history secret', 'sent'], [null, 'queued secret', 'pending']]);
        expect(db.load()).toEqual({ convs: [{ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 }], outbox: [{ clientMsgId: 'c2', convId: 1, body: 'queued secret', ts: 101, state: 'pending' }], lastClientId: 42, recentRequests: [['99999999-0000-4000-8000-000000000001', 'c2']] });
        expect(db.loadDraft(1)).toEqual({ text: 'draft secret' });
        expect(db.reactions.eventCursor(1)).toBe(0);
        expect(db.reactions.conversations()).toEqual([]);
        expect(db.reactions.reacts()).toEqual([]);
        expect(db.reactions.messageReacts(1, 1)).toEqual({ rows: [], reactionRev: 0, baseRev: 0, playedRev: 0 });
        expect(db.reactions.members(1)).toEqual([]);
      } finally { db.close(); }
    }
    const raw = new DatabaseSync(f.file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 6 });
      // The shared-frame columns are never created.
      expect((raw.prepare('PRAGMA table_info(messages)').all() as { name: string }[]).map((c) => c.name)).not.toContain('frame_id');
      expect(raw.prepare('SELECT event_cursor FROM conv_state').all()).toEqual([{ event_cursor: 0 }]);
      expect(() => raw.exec("INSERT INTO conversations VALUES (9, 'channel', NULL, NULL, NULL, 1, 0)")).toThrow(/CHECK/);
      expect(raw.prepare('SELECT reaction_rev, reacts_base_rev, reaction_played_rev FROM messages').all()).toEqual([{ reaction_rev: 0, reacts_base_rev: 0, reaction_played_rev: 0 }]);
      // A count of 0 is only a clear marker (empty react_key), and a real react needs at least one tap.
      expect(() => raw.exec("INSERT INTO message_reacts VALUES (1, 1, 'tom', 'heart', 0, 1)")).toThrow(/CHECK/);
      expect(() => raw.exec("INSERT INTO message_reacts VALUES (1, 1, 'tom', '', 2, 1)")).toThrow(/CHECK/);
    } finally { raw.close(); }
  });
  it('reopens a real v5 profile as v6: reactions already stored count as played', () => {
    const f = fixture();
    const v5 = new DatabaseSync(f.file);
    // Literal shipped v3..v5 steps, independent of the current upgrade implementation.
    v5.exec(`BEGIN;
      DROP TABLE draft_tombstones; DROP TABLE draft_migration;
      ALTER TABLE conv_state ADD COLUMN event_cursor INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE conversations (conv_id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('direct', 'group')),
        title_enc BLOB, peer_user TEXT, peer_name_enc BLOB, member_count INTEGER NOT NULL, updated_at REAL NOT NULL);
      CREATE TABLE reacts (react_id TEXT PRIMARY KEY, react_key TEXT NOT NULL, renderer TEXT NOT NULL,
        static_path TEXT NOT NULL, animation_path TEXT, sha256 TEXT NOT NULL);
      ALTER TABLE messages ADD COLUMN reaction_rev INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE messages ADD COLUMN reacts_base_rev INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE message_reacts (conv_id INTEGER NOT NULL, seq INTEGER NOT NULL, user_id TEXT NOT NULL, react_key TEXT NOT NULL,
        count INTEGER NOT NULL, rev INTEGER NOT NULL, CHECK ((react_key = '') = (count = 0)), CHECK (count >= 0),
        PRIMARY KEY (conv_id, seq, user_id, react_key)) WITHOUT ROWID;
      CREATE TABLE members (conv_id INTEGER NOT NULL, user_id TEXT NOT NULL, name_enc BLOB NOT NULL, PRIMARY KEY (conv_id, user_id)) WITHOUT ROWID;
      INSERT INTO message_reacts VALUES (1, 1, 'tom', 'heart', 2, 4);
      UPDATE messages SET reaction_rev = 4;
      PRAGMA user_version = 5;
      COMMIT`);
    v5.close();
    for (let i = 0; i < 2; i++) {
      const db = f.open();
      try {
        expect(db.messages('alice', { convId: 1, limit: 10 }).messages[0]).toMatchObject({ seq: 1, body: 'history secret' });
        expect(db.reactions.messageReacts(1, 1)).toEqual({ rows: [{ userId: 'tom', reactKey: 'heart', count: 2, rev: 4 }], reactionRev: 4, baseRev: 0, playedRev: 4 });
      } finally { db.close(); }
    }
    const raw = new DatabaseSync(f.file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 6 });
      expect(raw.prepare('SELECT reaction_rev, reaction_played_rev FROM messages').all()).toEqual([{ reaction_rev: 4, reaction_played_rev: 4 }]);
    } finally { raw.close(); }
  });
  it('refuses interrupted imports without trusting partial state or changing its marker', () => {
    const f = fixture(); const raw = new DatabaseSync(f.file);
    raw.exec("INSERT INTO ids VALUES ('migrating','1')"); raw.close();
    expect(f.open).toThrow('interrupted legacy import');
    const posted: unknown[] = [];
    const runtime = createDbRuntime({ post: (m) => posted.push(m), log });
    runtime.handle({ type: 'open', file: f.file, key: f.key.toString('base64'), user: 'alice' });
    expect(posted).toEqual([{ type: 'opened', ok: false, code: 'E_DB_IMPORT_INCOMPLETE' }]);
    runtime.handle({ type: 'close' });
    const preserved = new DatabaseSync(f.file);
    try { expect(preserved.prepare("SELECT v FROM ids WHERE k='migrating'").get()).toEqual({ v: '1' }); }
    finally { preserved.close(); }
  });
  it('keeps wrong-key and future-schema protection', () => {
    const f = fixture();
    expect(() => openChatDatabase({ file: f.file, key: randomBytes(32), log })).toThrow('key does not match');
    const raw = new DatabaseSync(f.file); raw.exec('PRAGMA user_version=99'); raw.close();
    expect(f.open).toThrow('schema is newer');
  });
});
