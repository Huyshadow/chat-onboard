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
const V7_TABLES = ['account_store', 'conv_receipts', 'conv_state', 'conversations', 'drafts', 'ids', 'members', 'message_reacts', 'messages', 'outbox', 'reacts'];
const tables = (raw: DatabaseSync) => (raw.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
function newDir() { const dir = mkdtempSync(join(tmpdir(), 'chat-schema-')); dirs.push(dir); return join(dir, 'chat.db'); }
/** An old-version file with sealed history, an outbox row and a draft: all of it must be gone after open. */
function oldFile(version: number) {
  const file = newDir(); const key = randomBytes(32);
  const raw = new DatabaseSync(file); raw.exec(V2);
  raw.prepare('INSERT INTO messages VALUES (1,1,?,?,?,?,NULL,NULL,NULL)').run('s1', 'alice', seal(key, 'history secret', aad.message({ convId: 1, serverId: 1, sender: 'alice', ts: 100, serverMsgId: 's1' })), 100);
  raw.exec('INSERT INTO conv_state VALUES (1,1,1,0)');
  raw.prepare('INSERT INTO outbox VALUES (?,1,?,101,\'pending\',NULL,NULL,0)').run('c2', seal(key, 'queued secret', aad.outbox('c2', 1)));
  raw.prepare('INSERT INTO drafts VALUES (1,?)').run(seal(key, 'draft secret', aad.draft(1)));
  raw.prepare('INSERT INTO ids VALUES (?,?)').run('lastClientId', '42');
  raw.prepare('INSERT INTO ids VALUES (?,?)').run('canary', seal(key, 'deskflow-db-canary-v1', 'deskflow:canary').toString('base64'));
  raw.exec(`PRAGMA user_version = ${version}`);
  raw.close();
  return { file, key, open: () => openChatDatabase({ file, key, log }) };
}
/** A current (v7) file with sealed history, built by the real schema code. */
function fixture() {
  const file = newDir(); const key = randomBytes(32);
  const db = openChatDatabase({ file, key, log });
  db.appendPage({ convId: 1, messages: [{ convId: 1, serverId: 1, serverMsgId: 's1', sender: 'alice', body: 'history secret', ts: 100 }], meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 } });
  db.close();
  return { file, key, open: () => openChatDatabase({ file, key, log }) };
}
describe('SQLite schema v7', () => {
  it('SCHEMA_VERSION is 7', () => { expect(SCHEMA_VERSION).toBe(7); });
  it('creates the v1 ERD tables on a new file', () => {
    const file = newDir();
    openChatDatabase({ file, key: randomBytes(32), log }).close();
    const raw = new DatabaseSync(file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 7 });
      expect(tables(raw)).toEqual(V7_TABLES);
      const cols = (t: string) => (raw.prepare(`PRAGMA table_info(${t})`).all() as { name: string; type: string; notnull: number; dflt_value: string | null; pk: number }[]);
      expect(cols('account_store').map((c) => [c.name, c.type, c.notnull, c.dflt_value, c.pk])).toEqual([
        ['user_id', 'TEXT', 0, null, 1], ['device_id', 'TEXT', 1, null, 0], ['pts', 'INTEGER', 1, null, 0], ['server_offset', 'INTEGER', 1, '0', 0],
      ]);
      expect(cols('conv_state').filter((c) => ['conv_id', 'synced_id', 'history_from'].includes(c.name)).map((c) => [c.name, c.notnull, c.dflt_value, c.pk])).toEqual([
        ['conv_id', 0, null, 1], ['synced_id', 1, '0', 0], ['history_from', 0, null, 0],
      ]);
      expect(cols('conv_receipts').map((c) => [c.name, c.notnull, c.dflt_value, c.pk])).toEqual([
        ['conv_id', 1, null, 1], ['user_id', 1, null, 2], ['delivered_id', 1, '0', 0], ['read_id', 1, '0', 0], ['read_at', 0, null, 0],
      ]);
    } finally { raw.close(); }
  });
  it.each([1, 2, 3, 4, 5, 6])('wipes a v%i file: the tables are recreated empty and user_version = 7', (version) => {
    const f = oldFile(version);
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
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 7 });
      expect(tables(raw)).toEqual(V7_TABLES);
      for (const t of ['messages', 'conv_state', 'outbox', 'drafts', 'account_store', 'conv_receipts']) expect(raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()).toEqual({ n: 0 });
    } finally { raw.close(); }
  });
  it('keeps a v7 file as it is', () => {
    const f = fixture();
    for (let i = 0; i < 2; i++) {
      const db = f.open();
      try { expect(db.messages('alice', { convId: 1, limit: 10 }).messages[0]).toMatchObject({ seq: 1, body: 'history secret' }); }
      finally { db.close(); }
    }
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
