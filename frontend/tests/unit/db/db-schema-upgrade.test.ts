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
const V2 = `
CREATE TABLE messages (conv_id INTEGER NOT NULL, seq INTEGER NOT NULL, server_msg_id TEXT NOT NULL, sender TEXT NOT NULL, body_enc BLOB NOT NULL, ts REAL NOT NULL, attachment_enc BLOB, media_id TEXT, client_msg_id TEXT, PRIMARY KEY (conv_id, seq)) WITHOUT ROWID;
CREATE INDEX messages_media ON messages (media_id) WHERE media_id IS NOT NULL;
CREATE TABLE conv_state (conv_id INTEGER PRIMARY KEY, cursor INTEGER NOT NULL, last_seq INTEGER NOT NULL, read_seq INTEGER NOT NULL);
CREATE TABLE outbox (client_msg_id TEXT PRIMARY KEY, conv_id INTEGER NOT NULL, body_enc BLOB NOT NULL, ts REAL NOT NULL, state TEXT NOT NULL, attachment_enc BLOB, media_id TEXT, position INTEGER NOT NULL);
CREATE TABLE ids (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE drafts (conv_id INTEGER PRIMARY KEY, text_enc BLOB NOT NULL);
CREATE TABLE draft_tombstones (conv_id INTEGER PRIMARY KEY);
CREATE TABLE draft_migration (id INTEGER PRIMARY KEY CHECK (id = 1), complete INTEGER NOT NULL CHECK (complete IN (0, 1)));
CREATE INDEX messages_search_order ON messages (ts DESC, conv_id DESC, seq DESC);
PRAGMA user_version = 2;`;
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'chat-v2-')); dirs.push(dir);
  const file = join(dir, 'chat.db'); const key = randomBytes(32);
  const raw = new DatabaseSync(file); raw.exec(V2);
  raw.prepare('INSERT INTO messages VALUES (1,1,?,?,?,?,NULL,NULL,NULL)').run('s1', 'alice', seal(key, 'history secret', aad.message({ convId: 1, seq: 1, sender: 'alice', ts: 100, serverMsgId: 's1' })), 100);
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
// An older file is a cache from before the v2 sync schema: it is wiped, never upgraded.
function current() {
  const dir = mkdtempSync(join(tmpdir(), 'chat-v6-')); dirs.push(dir);
  const file = join(dir, 'chat.db'); const key = randomBytes(32);
  const open = () => openChatDatabase({ file, key, log });
  open().close();
  return { file, key, open };
}
describe('SQLite profiles from older versions', () => {
  it('wipes an encrypted v2 profile (history, outbox, IDs, drafts) and opens it empty at v6', () => {
    const f = fixture();
    for (let i = 0; i < 2; i++) {
      const db = f.open();
      try {
        expect(db.messages('alice', { convId: 1, limit: 10 }).messages).toEqual([]);
        expect(db.load()).toEqual({ convs: [], outbox: [], lastClientId: 0, recentRequests: [] });
        expect(db.loadDraft(1)).toEqual({ text: '' });
      } finally { db.close(); }
    }
    const raw = new DatabaseSync(f.file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 6 });
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name)).toEqual(['conv_receipts', 'conv_state', 'conversations', 'drafts', 'ids', 'members', 'message_reacts', 'messages', 'meta', 'outbox', 'reacts', 'sync_cursor']);
    } finally { raw.close(); }
  });
  it('wipes a v3 profile and the fresh tables keep their defaults and checks', () => {
    const f = fixture();
    const v3 = new DatabaseSync(f.file);
    v3.exec('BEGIN; DROP TABLE draft_tombstones; DROP TABLE draft_migration; PRAGMA user_version = 3; COMMIT');
    v3.close();
    const db = f.open();
    try {
      expect(db.messages('alice', { convId: 1, limit: 10 }).messages).toEqual([]);
      expect(db.reactions.eventCursor(1)).toBe(0);
      expect(db.reactions.conversations()).toEqual([]);
      expect(db.reactions.reacts()).toEqual([]);
      expect(db.reactions.messageReacts(1, 1)).toBeNull();
      expect(db.reactions.members(1)).toEqual([]);
    } finally { db.close(); }
    const raw = new DatabaseSync(f.file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 6 });
      // The shared-frame columns are never created.
      expect((raw.prepare('PRAGMA table_info(messages)').all() as { name: string }[]).map((c) => c.name)).not.toContain('frame_id');
      raw.exec("INSERT INTO conv_state (conv_id, cursor, last_seq, read_seq) VALUES (1, 0, 0, 0)");
      raw.exec("INSERT INTO messages (conv_id, seq, server_msg_id, sender, body_enc, ts) VALUES (1, 1, 's1', 'bob', x'00', 1)");
      expect(raw.prepare('SELECT event_cursor FROM conv_state').all()).toEqual([{ event_cursor: 0 }]);
      expect(raw.prepare('SELECT reaction_rev, reacts_base_rev, server_id FROM messages').all()).toEqual([{ reaction_rev: 0, reacts_base_rev: 0, server_id: null }]);
      expect(() => raw.exec("INSERT INTO conversations VALUES (9, 'channel', NULL, NULL, NULL, 1, 0)")).toThrow(/CHECK/);
      // A count of 0 is only a clear marker (empty react_key), and a real react needs at least one tap.
      expect(() => raw.exec("INSERT INTO message_reacts VALUES (1, 1, 'tom', 'heart', 0, 1)")).toThrow(/CHECK/);
      expect(() => raw.exec("INSERT INTO message_reacts VALUES (1, 1, 'tom', '', 2, 1)")).toThrow(/CHECK/);
    } finally { raw.close(); }
  });
  it('refuses interrupted imports without trusting partial state or changing its marker', () => {
    const f = current(); const raw = new DatabaseSync(f.file);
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
    const f = current();
    expect(() => openChatDatabase({ file: f.file, key: randomBytes(32), log })).toThrow('key does not match');
    const raw = new DatabaseSync(f.file); raw.exec('PRAGMA user_version=99'); raw.close();
    expect(f.open).toThrow('schema is newer');
  });
});
