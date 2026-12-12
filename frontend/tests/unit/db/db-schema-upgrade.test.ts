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
const V14_TABLES = ['account_store', 'conv_last_react', 'conv_receipts', 'conv_state', 'conversations', 'drafts', 'file_meta', 'members', 'message_reacts', 'messages', 'react_uploads', 'reacts'];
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
/** A current (v14) file with sealed history, built by the real schema code. */
function fixture() {
  const file = newDir(); const key = randomBytes(32);
  const db = openChatDatabase({ file, key, log });
  db.appendPage({ convId: 1, messages: [{ convId: 1, serverId: 1, serverMsgId: 's1', sender: 'alice', body: 'history secret', ts: 100 }], meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 } });
  db.close();
  return { file, key, open: () => openChatDatabase({ file, key, log }) };
}
/** The v13 `message_reacts` (one row per user and emoji) in place of the v14 table and `conv_last_react`, to build old files. */
function oldReactsTable(raw: DatabaseSync) {
  raw.exec(`DROP TABLE message_reacts; DROP TABLE conv_last_react;
    CREATE TABLE message_reacts (conv_id INTEGER NOT NULL, server_id INTEGER NOT NULL, user_id TEXT NOT NULL, react_key TEXT NOT NULL,
      count INTEGER NOT NULL CHECK (count >= 1), reacted_at REAL NULL, PRIMARY KEY (conv_id, server_id, user_id, react_key)) WITHOUT ROWID;
    CREATE INDEX message_reacts_at ON message_reacts (conv_id, reacted_at);`);
}
describe('SQLite schema v14', () => {
  it('SCHEMA_VERSION is 15', () => { expect(SCHEMA_VERSION).toBe(15); });
  it('creates the v1 ERD tables on a new file', () => {
    const file = newDir();
    openChatDatabase({ file, key: randomBytes(32), log }).close();
    const raw = new DatabaseSync(file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 15 });
      expect(tables(raw)).toEqual(V14_TABLES);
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
        ['deleted', 1, 0], ['renderer', 1, 0], ['sha256', 1, 0], ['react_id', 1, 0], ['parts', 1, 0],
      ]);
      expect(cols('react_uploads').map((c) => [c.name, c.notnull, c.pk])).toEqual([
        ['upload_id', 1, 1], ['name', 1, 0], ['file_path', 0, 0], ['sha256', 1, 0], ['replaces_key', 0, 0], ['status', 1, 0], ['error', 0, 0], ['created_at', 1, 0],
      ]);
      expect(raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'reacts_owner'").get()).toEqual({ sql: 'CREATE INDEX reacts_owner ON reacts (owner_id)' });
      expect(() => raw.exec("INSERT INTO messages (conv_id, sender, sender_device_id, client_msg_id, status, body_enc, ts) VALUES (1, 'a', 'd', '1', 'queued', x'00', 1)")).toThrow(/CHECK/);
    } finally { raw.close(); }
  });
  it('v8 file is wiped to v14: conv_state has no read_seq, conv_receipts is empty and the only receipt store', () => {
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
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 15 });
      expect(tables(raw)).toEqual(V14_TABLES);
      expect((raw.prepare('PRAGMA table_info(conv_state)').all() as { name: string }[]).map((c) => c.name)).not.toContain('read_seq');
      expect(raw.prepare('SELECT COUNT(*) AS n FROM conv_receipts').get()).toEqual({ n: 0 });
    } finally { raw.close(); }
  });
  it('v9 file is wiped to v14: message_reacts is one row per message, conv_state has no event_cursor', () => {
    const f = v9File();
    for (let i = 0; i < 2; i++) {
      const db = f.open();
      try { expect(db.load()).toEqual({ convs: [] }); } finally { db.close(); }
    }
    const raw = new DatabaseSync(f.file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 15 });
      expect(tables(raw)).toEqual(V14_TABLES);
      const cols = (t: string) => (raw.prepare(`PRAGMA table_info(${t})`).all() as { name: string; type: string; notnull: number; pk: number }[]);
      expect(cols('message_reacts').map((c) => [c.name, c.type, c.notnull, c.pk])).toEqual([
        ['conv_id', 'INTEGER', 1, 1], ['server_id', 'INTEGER', 1, 2], ['reacts', 'TEXT', 1, 0], ['reacted_at', 'TEXT', 0, 0],
      ]);
      expect(cols('conv_last_react').map((c) => [c.name, c.type, c.notnull, c.pk])).toEqual([
        ['conv_id', 'INTEGER', 0, 1], ['server_id', 'INTEGER', 1, 0], ['user_id', 'TEXT', 1, 0], ['react_key', 'TEXT', 1, 0], ['reacted_at', 'REAL', 1, 0],
      ]);
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'message_reacts_at'").get()).toBeUndefined();
      expect(cols('conv_state').map((c) => c.name)).not.toContain('event_cursor');
      expect(raw.prepare('SELECT COUNT(*) AS n FROM message_reacts').get()).toEqual({ n: 0 });
      expect(() => raw.exec('INSERT INTO message_reacts (conv_id, server_id) VALUES (1, 1)')).toThrow(/NOT NULL/);
    } finally { raw.close(); }
  });
  it('v10 file is wiped to v14: reacts is keyed by react_key with owner_id, name, rev and deleted, and the owner index', () => {
    const f = v10File();
    for (let i = 0; i < 2; i++) {
      const db = f.open();
      try { expect(db.load()).toEqual({ convs: [] }); } finally { db.close(); }
    }
    const raw = new DatabaseSync(f.file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 15 });
      expect(tables(raw)).toEqual(V14_TABLES);
      expect(raw.prepare('SELECT COUNT(*) AS n FROM reacts').get()).toEqual({ n: 0 });
      expect((raw.prepare('PRAGMA table_info(reacts)').all() as { name: string; pk: number }[]).filter((c) => c.pk === 1).map((c) => c.name)).toEqual(['react_key']);
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'reacts_owner'").get()).toEqual({ name: 'reacts_owner' });
    } finally { raw.close(); }
  });
  it('v7 file is wiped to v14: outbox, ids and every row are gone, the tables are v14', () => {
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
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 15 });
      expect(tables(raw)).toEqual(V14_TABLES);
      for (const t of ['messages', 'conv_state', 'drafts', 'account_store']) expect(raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()).toEqual({ n: 0 });
    } finally { raw.close(); }
  });
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])('wipes a v%i file: the tables are recreated empty and user_version = 14', (version) => {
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
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 15 });
      expect(tables(raw)).toEqual(V14_TABLES);
      for (const t of ['messages', 'conv_state', 'drafts', 'account_store', 'conv_receipts']) expect(raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()).toEqual({ n: 0 });
    } finally { raw.close(); }
  });
  it('wipes a v14 file (no migration): reacts is recreated with the parts column', () => {
    const f = oldFile(14);
    const db = f.open();
    try {
      expect(db.load()).toEqual({ convs: [] });
      db.reactions.upsertReacts([{ reactKey: 'k', reactId: 'r', name: 'n', ownerId: null, rev: 1, deleted: false, renderer: 'svg', staticPath: null, animationPath: null, sha256: 'a'.repeat(64), parts: { idle: { mediaId: 'm', sha256: 'b'.repeat(64), bytes: 1 } } }]);
      expect(db.reactions.reacts()[0]?.parts).toEqual({ idle: { mediaId: 'm', sha256: 'b'.repeat(64), bytes: 1 } });
    } finally { db.close(); }
  });

  /** A real v12 file: a current file with the v13 column taken out and the version put back, with counts and revs the way v12 kept them. */
  function v12File() {
    const file = newDir(); const key = randomBytes(32);
    const account = { userId: 'bob', deviceId: 'd1' };
    const db = openChatDatabase({ file, key, log, account });
    db.appendPage({ convId: 1, messages: [{ convId: 1, serverId: 1, serverMsgId: 's1', sender: 'alice', body: 'history secret', ts: 100 }, { convId: 1, serverId: 2, serverMsgId: 's2', sender: 'bob', body: 'mine', ts: 101 }], meta: { convId: 1, cursor: 2, lastSeq: 2, readSeq: 0 } });
    db.appendPage({ convId: 2, messages: [{ convId: 2, serverId: 1, serverMsgId: 't1', sender: 'alice', body: 'other chat', ts: 102 }], meta: { convId: 2, cursor: 1, lastSeq: 1, readSeq: 0 } });
    db.close();
    const raw = new DatabaseSync(file);
    raw.exec('ALTER TABLE conv_state DROP COLUMN react_last_seq');
    raw.exec("UPDATE messages SET reaction_rev = 7, reaction_played_rev = 5 WHERE server_id IS NOT NULL");
    oldReactsTable(raw);
    raw.exec("INSERT INTO message_reacts VALUES (1, 1, '', 'heart', 3, NULL), (1, 1, 'bob', 'heart', 1, NULL), (1, 2, 'carol', 'wow', 2, 1764756000000), (1, 2, '', 'wow', 2, NULL)");
    raw.exec('PRAGMA user_version = 12');
    raw.close();
    return { file, key, open: () => openChatDatabase({ file, key, log, account }) };
  }
  it('a v12 file without reacts.parts gets the column on its way up (existing reacts get {})', () => {
    const f = v12File();
    const pre = new DatabaseSync(f.file);
    pre.exec('ALTER TABLE reacts DROP COLUMN parts');
    pre.exec("INSERT INTO reacts (react_key, static_path, animation_path, owner_id, name, rev, deleted, renderer, sha256, react_id) VALUES ('k', NULL, NULL, NULL, 'n', 1, 0, 'svg', '" + 'a'.repeat(64) + "', 'r')");
    pre.close();
    const db = f.open();
    try { expect(db.reactions.reacts()[0]?.parts).toEqual({}); } finally { db.close(); }
  });

  it('upgrades a v12 file to v13 in place: messages kept, react_last_seq 0, revs reset, counts cleared, every sent message stale', () => {
    const f = v12File();
    for (let i = 0; i < 2; i++) {
      const db = f.open();
      try {
        expect(db.messages('bob', { convId: 1, limit: 10 }).messages.map((m) => [m.seq, m.body])).toEqual([[1, 'history secret'], [2, 'mine']]);
        expect(db.messages('bob', { convId: 2, limit: 10 }).messages.map((m) => m.body)).toEqual(['other chat']);
      } finally { db.close(); }
    }
    const raw = new DatabaseSync(f.file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 15 });
      expect(tables(raw)).toEqual(V14_TABLES);
      expect(raw.prepare('SELECT conv_id, react_last_seq FROM conv_state ORDER BY conv_id').all()).toEqual([{ conv_id: 1, react_last_seq: 0 }, { conv_id: 2, react_last_seq: 0 }]);
      expect(raw.prepare("SELECT dflt_value, \"notnull\" FROM pragma_table_info('conv_state') WHERE name = 'react_last_seq'").get()).toEqual({ dflt_value: '0', notnull: 1 });
      // The old revs were per-message counters, not log seqs: they are zero again, and the first pull of each chat refills the counts.
      expect(raw.prepare('SELECT conv_id, server_id, reaction_rev, reaction_played_rev, react_stale FROM messages ORDER BY conv_id, server_id').all()).toEqual([
        { conv_id: 1, server_id: 1, reaction_rev: 0, reaction_played_rev: 0, react_stale: 1 },
        { conv_id: 1, server_id: 2, reaction_rev: 0, reaction_played_rev: 0, react_stale: 1 },
        { conv_id: 2, server_id: 1, reaction_rev: 0, reaction_played_rev: 0, react_stale: 1 },
      ]);
      // Replaying the log on top of v12's counts would count twice, so they are gone.
      expect(raw.prepare('SELECT COUNT(*) AS n FROM message_reacts').get()).toEqual({ n: 0 });
      expect(raw.prepare('SELECT COUNT(*) AS n FROM conv_last_react').get()).toEqual({ n: 0 });
      expect(raw.prepare("SELECT 1 FROM pragma_table_info('message_reacts') WHERE name = 'reacts'").get()).toBeDefined();
    } finally { raw.close(); }
  });
  /** A real v13 file: a current file whose reactions are put back in v13's one row per user and emoji, as that version kept them. */
  function v13File() {
    const file = newDir(); const key = randomBytes(32);
    const account = { userId: 'bob', deviceId: 'd1' };
    const db = openChatDatabase({ file, key, log, account });
    db.appendPage({ convId: 1, messages: [
      { convId: 1, serverId: 1, serverMsgId: 's1', sender: 'alice', body: 'theirs', ts: 100 },
      { convId: 1, serverId: 2, serverMsgId: 's2', sender: 'bob', body: 'mine', ts: 101 },
      { convId: 1, serverId: 3, serverMsgId: 's3', sender: 'bob', body: 'mine too', ts: 102 },
    ], meta: { convId: 1, cursor: 3, lastSeq: 3, readSeq: 0 } });
    db.appendPage({ convId: 2, messages: [{ convId: 2, serverId: 1, serverMsgId: 't1', sender: 'alice', body: 'other chat', ts: 103 }], meta: { convId: 2, cursor: 1, lastSeq: 1, readSeq: 0 } });
    db.close();
    const raw = new DatabaseSync(file);
    oldReactsTable(raw);
    raw.exec("INSERT OR IGNORE INTO account_store (user_id, device_id, pts) VALUES ('bob', 'd1', 5)");
    raw.exec(`INSERT INTO message_reacts VALUES
      (1, 1, '', 'heart', 3, NULL), (1, 1, 'bob', 'heart', 1, NULL), (1, 1, 'dave', 'heart', 2, 1764760000000),
      (1, 2, '', 'wow', 3, NULL), (1, 2, 'bob', 'wow', 1, NULL), (1, 2, 'carol', 'wow', 2, 1764756000000),
      (1, 3, '', 'like', 1, NULL), (1, 3, 'erin', 'like', 1, 1764758000000),
      (1, 9, '', 'wow', 1, NULL), (1, 9, 'zed', 'wow', 1, 1764770000000)`);
    raw.exec('PRAGMA user_version = 13');
    raw.close();
    return { file, key, open: () => openChatDatabase({ file, key, log, account }) };
  }
  it('upgrades a v13 file to v14 in place: one row per message keeps every count, and the chat list keeps its newest reaction', () => {
    const f = v13File();
    for (let i = 0; i < 2; i++) {
      const db = f.open();
      try {
        expect(db.messages('bob', { convId: 1, limit: 10 }).messages.map((m) => m.body)).toEqual(['theirs', 'mine', 'mine too']);
        expect(db.reactions.messageReacts(1, 1)?.rows).toEqual([
          { userId: '', reactKey: 'heart', count: 3 }, { userId: 'bob', reactKey: 'heart', count: 1 }, { userId: 'dave', reactKey: 'heart', count: 2 },
        ]);
        expect(db.reactions.messageReacts(1, 2)?.rows).toEqual([
          { userId: '', reactKey: 'wow', count: 3 }, { userId: 'bob', reactKey: 'wow', count: 1 }, { userId: 'carol', reactKey: 'wow', count: 2 },
        ]);
        // Newest timed who entry on a message of mine: bob's message 3 (erin, 1764758000000); message 1 is alice's and 9 is not stored.
        expect(db.conversations().items.find((c) => c.convId === 1)?.lastReact).toEqual({ at: 1764758000000, by: 'erin', emoji: 'like' });
        expect(db.conversations().items.find((c) => c.convId === 2)?.lastReact).toBeUndefined();
      } finally { db.close(); }
    }
    const raw = new DatabaseSync(f.file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 15 });
      expect(tables(raw)).toEqual(V14_TABLES);
      expect(raw.prepare('SELECT conv_id, server_id FROM message_reacts ORDER BY conv_id, server_id').all()).toEqual([
        { conv_id: 1, server_id: 1 }, { conv_id: 1, server_id: 2 }, { conv_id: 1, server_id: 3 }, { conv_id: 1, server_id: 9 },
      ]);
      expect(raw.prepare('SELECT conv_id, server_id, user_id, react_key, reacted_at FROM conv_last_react').all()).toEqual([
        { conv_id: 1, server_id: 3, user_id: 'erin', react_key: 'like', reacted_at: 1764758000000 },
      ]);
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE name = 'message_reacts_at'").get()).toBeUndefined();
    } finally { raw.close(); }
  });
  it('a v13 file upgraded keeps working: a new log page folds into the packed row', () => {
    const f = v13File();
    const db = f.open();
    try {
      db.reactions.applyReactLog(1, [{ seq: 1, msg: 2, user: 'carol', key: 'wow', op: 'clear', amount: 2, at: '2026-12-03T10:00:00Z' }], 1);
      expect(db.reactions.messageReacts(1, 2)?.rows).toEqual([{ userId: '', reactKey: 'wow', count: 1 }, { userId: 'bob', reactKey: 'wow', count: 1 }]);
      expect(db.conversations().items.find((c) => c.convId === 1)?.lastReact).toEqual({ at: 1764758000000, by: 'erin', emoji: 'like' });
    } finally { db.close(); }
  });
  it('a v12 file upgraded keeps working: the first log page fills the counts and moves the cursor', () => {
    const f = v12File();
    const db = f.open();
    try {
      const applied = db.reactions.applyReactLog(1, [{ seq: 5, msg: 1, user: 'carol', key: 'heart', op: 'add', amount: 1, at: '2026-12-03T10:00:00Z' }], 5);
      expect(applied).toEqual([{ conv: 1, serverId: 1, rev: 5, added: [] }]);
      expect(db.reactions.reactLastSeq(1)).toBe(5);
      expect(db.reactions.reactLastSeq(2)).toBe(0);
      expect(db.reactions.messageReacts(1, 1)).toMatchObject({ rows: [{ userId: '', reactKey: 'heart', count: 1 }, { userId: 'carol', reactKey: 'heart', count: 1 }], reactionRev: 5 });
    } finally { db.close(); }
  });
  it('keeps a v14 file as it is', () => {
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
