import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { SCHEMA_VERSION } from '../../../src/db/adapters/sqlite/schema';
import { createDbRuntime } from '../../../src/db/runtime';
import { aad } from '../../../src/db/adapters/crypto/aad';
import { seal } from '../../../src/db/adapters/crypto/crypto';
import { createLogger } from '../../../src/platform/logger';

const log = createLogger([]);
const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })); });
// Literal shipped v2 schema (post-rename shaped): independent of the current schema code. v7 wipes every older file.
const V2 = `
CREATE TABLE messages (conv_id INTEGER NOT NULL, server_id INTEGER NOT NULL, server_msg_id TEXT NOT NULL, sender TEXT NOT NULL, body_enc BLOB NOT NULL, ts REAL NOT NULL, attachment_enc BLOB, media_id TEXT, client_msg_id TEXT, PRIMARY KEY (conv_id, server_id)) WITHOUT ROWID;
CREATE INDEX messages_media ON messages (media_id) WHERE media_id IS NOT NULL;
CREATE TABLE conv_state (conv_id INTEGER PRIMARY KEY, cursor INTEGER NOT NULL, last_seq INTEGER NOT NULL, read_seq INTEGER NOT NULL);
CREATE TABLE outbox (client_msg_id TEXT PRIMARY KEY, conv_id INTEGER NOT NULL, body_enc BLOB NOT NULL, ts REAL NOT NULL, state TEXT NOT NULL, attachment_enc BLOB, media_id TEXT, position INTEGER NOT NULL);
CREATE TABLE ids (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE drafts (conv_id INTEGER PRIMARY KEY, text_enc BLOB NOT NULL);
CREATE TABLE draft_tombstones (conv_id INTEGER PRIMARY KEY);
CREATE TABLE draft_migration (id INTEGER PRIMARY KEY CHECK (id = 1), complete INTEGER NOT NULL CHECK (complete IN (0, 1)));
CREATE INDEX messages_search_order ON messages (ts DESC, conv_id DESC, server_id DESC);`;
// Literal shipped v7 tables (v1/1): messages keyed by (conv_id, server_id), a separate outbox and ids.
const V7 = `
CREATE TABLE account_store (user_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, pts INTEGER NOT NULL, server_offset INTEGER NOT NULL DEFAULT 0);
CREATE TABLE messages (conv_id INTEGER NOT NULL, server_id INTEGER NOT NULL, server_msg_id TEXT NOT NULL, sender TEXT NOT NULL,
  body_enc BLOB NOT NULL, ts REAL NOT NULL, attachment_enc BLOB, media_id TEXT, client_msg_id TEXT,
  reaction_rev INTEGER NOT NULL DEFAULT 0, reacts_base_rev INTEGER NOT NULL DEFAULT 0, reaction_played_rev INTEGER NOT NULL DEFAULT 0,
  recalled INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (conv_id, server_id)) WITHOUT ROWID;
CREATE TABLE conv_state (conv_id INTEGER PRIMARY KEY, synced_id INTEGER NOT NULL DEFAULT 0, history_from INTEGER,
  cursor INTEGER NOT NULL DEFAULT 0, last_seq INTEGER NOT NULL DEFAULT 0, read_seq INTEGER NOT NULL DEFAULT 0, event_cursor INTEGER NOT NULL DEFAULT 0,
  unread INTEGER NOT NULL DEFAULT 0);
CREATE TABLE outbox (client_msg_id TEXT PRIMARY KEY, conv_id INTEGER NOT NULL, body_enc BLOB NOT NULL, ts REAL NOT NULL,
  state TEXT NOT NULL, attachment_enc BLOB, media_id TEXT, position INTEGER NOT NULL);
CREATE TABLE ids (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE drafts (conv_id INTEGER PRIMARY KEY, text_enc BLOB NOT NULL);`;
const V12_TABLES = ['account_store', 'conv_receipts', 'conv_state', 'conversations', 'drafts', 'file_meta', 'members', 'message_reacts', 'messages', 'react_uploads', 'reacts'];
const tables = (raw: DatabaseSync) => (raw.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
function newDir() { const dir = mkdtempSync(join(tmpdir(), 'chat-schema-')); dirs.push(dir); return join(dir, 'chat.db'); }
/** An old-version file with sealed history, an outbox row and a draft: all of it must be gone after open. */
function oldFile(version: number) {
  const file = newDir(); const key = randomBytes(32);
  const raw = new DatabaseSync(file); raw.exec(V2);
  raw.prepare('INSERT INTO messages VALUES (1,1,?,?,?,?,NULL,NULL,NULL)').run('s1', 'alice', seal(key, 'history secret', aad.message({ convId: 1, serverId: 1, sender: 'alice', ts: 100, serverMsgId: 's1' })), 100);
  raw.exec('INSERT INTO conv_state VALUES (1,1,1,0)');
  raw.prepare('INSERT INTO outbox VALUES (?,1,?,101,\'pending\',NULL,NULL,0)').run('c2', seal(key, 'queued secret', JSON.stringify(['outbox', 'c2', 1])));
  raw.prepare('INSERT INTO drafts VALUES (1,?)').run(seal(key, 'draft secret', aad.draft(1)));
  raw.prepare('INSERT INTO ids VALUES (?,?)').run('lastClientId', '42');
  raw.prepare('INSERT INTO ids VALUES (?,?)').run('canary', seal(key, 'deskflow-db-canary-v1', 'deskflow:canary').toString('base64'));
  raw.exec(`PRAGMA user_version = ${version}`);
  raw.close();
  return { file, key, open: () => openChatDatabase({ file, key, log }) };
}
/** A v7 file (v1/1) with a sent row, an outbox row, its client ids and a draft: all of it must be gone after open. */
function v7File() {
  const file = newDir(); const key = randomBytes(32);
  const raw = new DatabaseSync(file); raw.exec(V7);
  raw.prepare('INSERT INTO messages (conv_id, server_id, server_msg_id, sender, body_enc, ts) VALUES (1,1,?,?,?,?)').run('s1', 'alice', seal(key, 'history secret', aad.message({ convId: 1, serverId: 1, sender: 'alice', ts: 100, serverMsgId: 's1' })), 100);
  raw.exec("INSERT INTO conv_state (conv_id, synced_id, cursor, last_seq) VALUES (1,1,1,1)");
  raw.exec("INSERT INTO account_store VALUES ('alice','d1',5,0)");
  raw.prepare("INSERT INTO outbox VALUES ('1764000000001',1,zeroblob(40),101,'pending',NULL,NULL,0)").run();
  raw.prepare('INSERT INTO drafts VALUES (1,?)').run(seal(key, 'draft secret', aad.draft(1)));
  raw.prepare('INSERT INTO ids VALUES (?,?)').run('lastClientId', '1764000000001');
  raw.prepare('INSERT INTO ids VALUES (?,?)').run('canary', seal(key, 'deskflow-db-canary-v1', 'deskflow:canary').toString('base64'));
  raw.exec('PRAGMA user_version = 7');
  raw.close();
  return { file, key, open: () => openChatDatabase({ file, key, log, account: { userId: 'alice', deviceId: 'd1' } }) };
}
// Literal shipped v8 conv_state (v1/2): my read id lives in conv_state.read_seq. v9 wipes it: conv_receipts is the only store.
function v8File() {
  const file = newDir(); const key = randomBytes(32);
  const raw = new DatabaseSync(file);
  raw.exec(`CREATE TABLE conv_state (conv_id INTEGER PRIMARY KEY, synced_id INTEGER NOT NULL DEFAULT 0, history_from INTEGER,
    cursor INTEGER NOT NULL DEFAULT 0, last_seq INTEGER NOT NULL DEFAULT 0, read_seq INTEGER NOT NULL DEFAULT 0, event_cursor INTEGER NOT NULL DEFAULT 0, unread INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE conv_receipts (conv_id INTEGER NOT NULL, user_id TEXT NOT NULL, delivered_id INTEGER NOT NULL DEFAULT 0, read_id INTEGER NOT NULL DEFAULT 0, read_at REAL, PRIMARY KEY (conv_id, user_id)) WITHOUT ROWID;
    INSERT INTO conv_state VALUES (1, 5, NULL, 5, 5, 3, 0, 2); INSERT INTO conv_receipts VALUES (1, 'bob', 4, 3, 100);
    PRAGMA user_version = 8`);
  raw.close();
  return { file, key, open: () => openChatDatabase({ file, key, log, account: { userId: 'alice', deviceId: 'd1' } }) };
}
// Literal shipped v9 tables (v1/3): message_reacts is keyed by seq with a per-row rev, and conv_state has event_cursor.
// v10 wipes it: a message's reactions are one full set at messages.reaction_rev (spec §8.8).
function v9File() {
  const file = newDir(); const key = randomBytes(32);
  const raw = new DatabaseSync(file);
  raw.exec(`CREATE TABLE conv_state (conv_id INTEGER PRIMARY KEY, synced_id INTEGER NOT NULL DEFAULT 0, history_from INTEGER,
    cursor INTEGER NOT NULL DEFAULT 0, last_seq INTEGER NOT NULL DEFAULT 0, event_cursor INTEGER NOT NULL DEFAULT 0, unread INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE message_reacts (conv_id INTEGER NOT NULL, seq INTEGER NOT NULL, user_id TEXT NOT NULL, react_key TEXT NOT NULL,
      count INTEGER NOT NULL, rev INTEGER NOT NULL, CHECK ((react_key = '') = (count = 0)), CHECK (count >= 0), PRIMARY KEY (conv_id, seq, user_id, react_key)) WITHOUT ROWID;
    INSERT INTO conv_state VALUES (1, 5, NULL, 5, 5, 7, 2); INSERT INTO message_reacts VALUES (1, 2, 'tom', 'heart', 2, 4);
    PRAGMA user_version = 9`);
  raw.close();
  return { file, key, open: () => openChatDatabase({ file, key, log, account: { userId: 'alice', deviceId: 'd1' } }) };
}
// Literal shipped v10 tables (v1/4): reacts is keyed by react_id with no owner, name, rev or deleted.
// v11 wipes it: the ERD's reacts is keyed by react_key with an owner index ("My reacts", v1/5a).
function v10File() {
  const file = newDir(); const key = randomBytes(32);
  const raw = new DatabaseSync(file);
  raw.exec(`CREATE TABLE reacts (react_id TEXT PRIMARY KEY, react_key TEXT NOT NULL, renderer TEXT NOT NULL,
      static_path TEXT NOT NULL, animation_path TEXT, sha256 TEXT NOT NULL);
    INSERT INTO reacts VALUES ('r1', 'heart', 'svg', 'reacts/heart/1.svg', NULL, 'a');
    PRAGMA user_version = 10`);
  raw.close();
  return { file, key, open: () => openChatDatabase({ file, key, log, account: { userId: 'alice', deviceId: 'd1' } }) };
}
/** A current (v12) file with sealed history, built by the real schema code. */
function fixture() {
  const file = newDir(); const key = randomBytes(32);
  const db = openChatDatabase({ file, key, log });
  db.appendPage({ convId: 1, messages: [{ convId: 1, serverId: 1, serverMsgId: 's1', sender: 'alice', body: 'history secret', ts: 100 }], meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 } });
  db.close();
  return { file, key, open: () => openChatDatabase({ file, key, log }) };
}
describe('SQLite schema v12', () => {
  it('SCHEMA_VERSION is 12', () => { expect(SCHEMA_VERSION).toBe(12); });
  it('creates the v1 ERD tables on a new file', () => {
    const file = newDir();
    openChatDatabase({ file, key: randomBytes(32), log }).close();
    const raw = new DatabaseSync(file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 12 });
      expect(tables(raw)).toEqual(V12_TABLES);
      const cols = (t: string) => (raw.prepare(`PRAGMA table_info(${t})`).all() as { name: string; type: string; notnull: number; dflt_value: string | null; pk: number }[]);
      expect(cols('account_store').map((c) => [c.name, c.type, c.notnull, c.dflt_value, c.pk])).toEqual([
        ['user_id', 'TEXT', 0, null, 1], ['device_id', 'TEXT', 1, null, 0], ['pts', 'INTEGER', 1, null, 0], ['server_offset', 'INTEGER', 1, '0', 0], ['writer_epoch', 'INTEGER', 1, '0', 0],
      ]);
      expect(cols('conv_state').filter((c) => ['conv_id', 'synced_id', 'history_from'].includes(c.name)).map((c) => [c.name, c.notnull, c.dflt_value, c.pk])).toEqual([
        ['conv_id', 0, null, 1], ['synced_id', 1, '0', 0], ['history_from', 0, null, 0],
      ]);
      expect(cols('conv_receipts').map((c) => [c.name, c.notnull, c.dflt_value, c.pk])).toEqual([
        ['conv_id', 1, null, 1], ['user_id', 1, null, 2], ['delivered_id', 1, '0', 0], ['read_id', 1, '0', 0], ['read_at', 0, null, 0],
      ]);
      // v8 (spec §6.2): one table for sent and unsent rows, keyed by (sender, sender_device_id, client_msg_id).
      expect(cols('messages').filter((c) => ['conv_id', 'server_id', 'server_msg_id', 'sender', 'sender_device_id', 'client_msg_id', 'status', 'attempts'].includes(c.name))
        .map((c) => [c.name, c.notnull, c.dflt_value, c.pk])).toEqual([
        ['conv_id', 1, null, 0], ['server_id', 0, null, 0], ['server_msg_id', 0, null, 0], ['sender', 1, null, 1],
        ['sender_device_id', 1, null, 2], ['client_msg_id', 1, null, 3], ['status', 1, null, 0], ['attempts', 1, '0', 0],
      ]);
      const indexes = raw.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages' AND sql IS NOT NULL ORDER BY name").all() as { name: string; sql: string }[];
      expect(indexes.find((i) => i.name === 'messages_unsent')?.sql).toMatch(/ON messages \(client_msg_id\) WHERE status <> 'sent'/);
      const unique = raw.prepare("SELECT il.name FROM pragma_index_list('messages') il WHERE il.\"unique\" = 1 AND il.origin = 'u'").all() as { name: string }[];
      expect(unique.map((u) => (raw.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(u.name) as { name: string }[]).map((c) => c.name))).toEqual([['conv_id', 'server_id']]);
      // v11 (v1/5a): the ERD's reacts, keyed by react_key, with the owner index for "My reacts".
      expect(cols('reacts').map((c) => [c.name, c.notnull, c.pk])).toEqual([
        ['react_key', 1, 1], ['static_path', 0, 0], ['animation_path', 0, 0], ['owner_id', 0, 0], ['name', 1, 0], ['rev', 1, 0],
        ['deleted', 1, 0], ['renderer', 1, 0], ['sha256', 1, 0], ['react_id', 1, 0],
      ]);
      expect(cols('react_uploads').map((c) => [c.name, c.notnull, c.pk])).toEqual([
        ['upload_id', 1, 1], ['name', 1, 0], ['file_path', 0, 0], ['sha256', 1, 0], ['replaces_key', 0, 0], ['status', 1, 0], ['error', 0, 0], ['created_at', 1, 0],
      ]);
      expect(raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'reacts_owner'").get()).toEqual({ sql: 'CREATE INDEX reacts_owner ON reacts (owner_id)' });
      expect(() => raw.exec("INSERT INTO messages (conv_id, sender, sender_device_id, client_msg_id, status, body_enc, ts) VALUES (1, 'a', 'd', '1', 'queued', x'00', 1)")).toThrow(/CHECK/);
    } finally { raw.close(); }
  });
  it('v8 file is wiped to v12: conv_state has no read_seq, conv_receipts is empty and the only receipt store', () => {
    const f = v8File();
    for (let i = 0; i < 2; i++) {
      const db = f.open();
      try {
        expect(db.load()).toEqual({ convs: [] });
        expect(db.loadReceipts()).toEqual([]);
      } finally { db.close(); }
    }
    const raw = new DatabaseSync(f.file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 12 });
      expect(tables(raw)).toEqual(V12_TABLES);
      expect((raw.prepare('PRAGMA table_info(conv_state)').all() as { name: string }[]).map((c) => c.name)).not.toContain('read_seq');
      expect(raw.prepare('SELECT COUNT(*) AS n FROM conv_receipts').get()).toEqual({ n: 0 });
    } finally { raw.close(); }
  });
  it('v9 file is wiped to v12: message_reacts is keyed by server_id with no per-row rev, conv_state has no event_cursor', () => {
    const f = v9File();
    for (let i = 0; i < 2; i++) {
      const db = f.open();
      try { expect(db.load()).toEqual({ convs: [] }); } finally { db.close(); }
    }
    const raw = new DatabaseSync(f.file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 12 });
      expect(tables(raw)).toEqual(V12_TABLES);
      const cols = (t: string) => (raw.prepare(`PRAGMA table_info(${t})`).all() as { name: string; type: string; notnull: number; pk: number }[]);
      expect(cols('message_reacts').map((c) => [c.name, c.type, c.notnull, c.pk])).toEqual([
        ['conv_id', 'INTEGER', 1, 1], ['server_id', 'INTEGER', 1, 2], ['user_id', 'TEXT', 1, 3], ['react_key', 'TEXT', 1, 4], ['count', 'INTEGER', 1, 0], ['reacted_at', 'REAL', 0, 0],
      ]);
      expect(cols('conv_state').map((c) => c.name)).not.toContain('event_cursor');
      expect(raw.prepare('SELECT COUNT(*) AS n FROM message_reacts').get()).toEqual({ n: 0 });
      expect(() => raw.exec("INSERT INTO message_reacts (conv_id, server_id, user_id, react_key, count) VALUES (1, 1, 'a', 'heart', 0)")).toThrow(/CHECK/);
    } finally { raw.close(); }
  });
  it('v10 file is wiped to v12: reacts is keyed by react_key with owner_id, name, rev and deleted, and the owner index', () => {
    const f = v10File();
    for (let i = 0; i < 2; i++) {
      const db = f.open();
      try { expect(db.load()).toEqual({ convs: [] }); } finally { db.close(); }
    }
    const raw = new DatabaseSync(f.file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 12 });
      expect(tables(raw)).toEqual(V12_TABLES);
      expect(raw.prepare('SELECT COUNT(*) AS n FROM reacts').get()).toEqual({ n: 0 });
      expect((raw.prepare('PRAGMA table_info(reacts)').all() as { name: string; pk: number }[]).filter((c) => c.pk === 1).map((c) => c.name)).toEqual(['react_key']);
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'reacts_owner'").get()).toEqual({ name: 'reacts_owner' });
    } finally { raw.close(); }
  });
  it('v7 file is wiped to v12: outbox, ids and every row are gone, the tables are v12', () => {
    const f = v7File();
    for (let i = 0; i < 2; i++) {
      const db = f.open();
      try {
        expect(db.messages('alice', { convId: 1, limit: 10 }).messages).toEqual([]);
        expect(db.loadUnsent()).toEqual([]);
        expect(db.maxClientMsgId('d1')).toBe('');
        expect(db.loadPts()).toBe(0);
        expect(db.loadDraft(1)).toEqual({ text: '' });
      } finally { db.close(); }
    }
    const raw = new DatabaseSync(f.file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 12 });
      expect(tables(raw)).toEqual(V12_TABLES);
      for (const t of ['messages', 'conv_state', 'drafts', 'account_store']) expect(raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()).toEqual({ n: 0 });
    } finally { raw.close(); }
  });
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])('wipes a v%i file: the tables are recreated empty and user_version = 12', (version) => {
    const f = oldFile(version);
    for (let i = 0; i < 2; i++) {
      const db = f.open();
      try {
        expect(db.messages('alice', { convId: 1, limit: 10 }).messages).toEqual([]);
        expect(db.load()).toEqual({ convs: [] });
        expect(db.loadUnsent()).toEqual([]);
        expect(db.loadDraft(1)).toEqual({ text: '' });
      } finally { db.close(); }
    }
    const raw = new DatabaseSync(f.file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 12 });
      expect(tables(raw)).toEqual(V12_TABLES);
      for (const t of ['messages', 'conv_state', 'drafts', 'account_store', 'conv_receipts']) expect(raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()).toEqual({ n: 0 });
    } finally { raw.close(); }
  });
  it('keeps a v12 file as it is', () => {
    const f = fixture();
    for (let i = 0; i < 2; i++) {
      const db = f.open();
      try { expect(db.messages('alice', { convId: 1, limit: 10 }).messages[0]).toMatchObject({ seq: 1, body: 'history secret' }); }
      finally { db.close(); }
    }
  });
  it('refuses interrupted imports without trusting partial state or changing its marker', () => {
    const f = fixture(); const raw = new DatabaseSync(f.file);
    raw.exec("INSERT INTO file_meta VALUES ('migrating','1')"); raw.close();
    expect(f.open).toThrow('interrupted legacy import');
    const posted: unknown[] = [];
    const runtime = createDbRuntime({ post: (m) => posted.push(m), log });
    runtime.handle({ type: 'open', file: f.file, key: f.key.toString('base64'), user: 'alice' });
    expect(posted).toEqual([{ type: 'opened', ok: false, code: 'E_DB_IMPORT_INCOMPLETE' }]);
    runtime.handle({ type: 'close' });
    const preserved = new DatabaseSync(f.file);
    try { expect(preserved.prepare("SELECT v FROM file_meta WHERE k='migrating'").get()).toEqual({ v: '1' }); }
    finally { preserved.close(); }
  });
  it('keeps wrong-key and future-schema protection', () => {
    const f = fixture();
    expect(() => openChatDatabase({ file: f.file, key: randomBytes(32), log })).toThrow('key does not match');
    const raw = new DatabaseSync(f.file); raw.exec('PRAGMA user_version=99'); raw.close();
    expect(f.open).toThrow('schema is newer');
  });
});
