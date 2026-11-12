import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { aad } from '../../../src/db/adapters/crypto/aad';
import { open, seal } from '../../../src/db/adapters/crypto/crypto';
import { createLogger } from '../../../src/platform/logger';

const log = createLogger([]);
const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })); });

// Literal shipped v3 schema: independent of the current upgrade implementation.
const V3 = `
CREATE TABLE messages (conv_id INTEGER NOT NULL, seq INTEGER NOT NULL, server_msg_id TEXT NOT NULL, sender TEXT NOT NULL, body_enc BLOB NOT NULL, ts REAL NOT NULL, attachment_enc BLOB, media_id TEXT, client_msg_id TEXT, PRIMARY KEY (conv_id, seq)) WITHOUT ROWID;
CREATE INDEX messages_media ON messages (media_id) WHERE media_id IS NOT NULL;
CREATE TABLE conv_state (conv_id INTEGER PRIMARY KEY, cursor INTEGER NOT NULL, last_seq INTEGER NOT NULL, read_seq INTEGER NOT NULL);
CREATE TABLE outbox (client_msg_id TEXT PRIMARY KEY, conv_id INTEGER NOT NULL, body_enc BLOB NOT NULL, ts REAL NOT NULL, state TEXT NOT NULL, attachment_enc BLOB, media_id TEXT, position INTEGER NOT NULL);
CREATE TABLE ids (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE drafts (conv_id INTEGER PRIMARY KEY, text_enc BLOB NOT NULL);
CREATE INDEX messages_search_order ON messages (ts DESC, conv_id DESC, seq DESC);
PRAGMA user_version = 3;`;

const V4_TABLES = ['client_outbox', 'conv_state', 'conversation_members', 'conversations', 'drafts', 'ids', 'message_reactions', 'messages', 'read_state', 'sync_cursors', 'user_sync_cursor'];
const V4_INDEXES = ['client_outbox_due', 'conversations_updated', 'messages_conv_seq', 'messages_media', 'messages_pending', 'messages_request_key', 'messages_search_order', 'messages_sender_client', 'messages_server_id'];

// recentRequests keys must be UUIDs for load() (ChatSnapshot schema); the brief's 'rk-1' would be dropped there.
const RK = '99999999-0000-4000-8000-000000000001';

type Seed = (raw: DatabaseSync, key: Buffer) => void;

function fixture(seed: Seed = () => {}, opts: { recentRequests?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'chat-v3-')); dirs.push(dir);
  const file = join(dir, 'chat.db'); const key = randomBytes(32);
  const raw = new DatabaseSync(file); raw.exec(V3);
  raw.prepare('INSERT INTO messages VALUES (1,1,?,?,?,?,NULL,NULL,NULL)').run('s1', 'alice', seal(key, 'history secret', aad.message({ convId: 1, seq: 1, sender: 'alice', ts: 100, serverMsgId: 's1' })), 100);
  raw.exec('INSERT INTO conv_state VALUES (1,1,1,0)');
  raw.prepare('INSERT INTO outbox VALUES (?,1,?,101,\'pending\',NULL,NULL,0)').run('c2', seal(key, 'queued secret', aad.outbox('c2', 1)));
  raw.prepare('INSERT INTO ids VALUES (?,?)').run('lastClientId', '42');
  raw.prepare('INSERT INTO ids VALUES (?,?)').run('recentRequests', opts.recentRequests ?? JSON.stringify([[RK, 'c2']]));
  raw.prepare('INSERT INTO ids VALUES (?,?)').run('canary', seal(key, 'deskflow-db-canary-v1', 'deskflow:canary').toString('base64'));
  seed(raw, key);
  raw.close();
  return { file, key, open: () => openChatDatabase({ file, key, log, user: 'alice' }) };
}

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'chat-v4-')); dirs.push(dir);
  const file = join(dir, 'chat.db'); const key = randomBytes(32);
  return { file, key, open: () => openChatDatabase({ file, key, log, user: 'alice' }) };
}

const names = (raw: DatabaseSync, type: 'table' | 'index') =>
  raw.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name").all(type).map((r) => r['name'] as string);
const tables = (raw: DatabaseSync) => names(raw, 'table');
const indexes = (raw: DatabaseSync) => names(raw, 'index');
const count = (raw: DatabaseSync, t: string) => (raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
const localIds = (raw: DatabaseSync) => raw.prepare('SELECT local_id FROM messages ORDER BY local_id').all().map((r) => r['local_id']);

/** Every row of every table, ordered by primary key. */
function dump(raw: DatabaseSync): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const t of tables(raw)) {
    const pk = raw.prepare('SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk').all(t).map((r) => r['name'] as string);
    out[t] = raw.prepare(`SELECT * FROM ${t} ORDER BY ${pk.join(', ')}`).all();
  }
  return out;
}

function withRaw<T>(file: string, work: (raw: DatabaseSync) => T): T {
  const raw = new DatabaseSync(file);
  try { return work(raw); } finally { raw.close(); }
}

function openClose(f: { open: () => { close(): void } }): void {
  f.open().close();
}

describe('SQLite v3 → v4 client-first schema', () => {
  it('maps every v3 row to v4 and keeps the ciphertexts openable', () => {
    const f = fixture();
    openClose(f);
    withRaw(f.file, (raw) => {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 4 });
      expect(tables(raw)).toEqual(V4_TABLES);
      const acked = raw.prepare("SELECT * FROM messages WHERE local_id = 'm:1:1'").get() as Record<string, unknown> & { body_enc: Uint8Array };
      expect(acked).toMatchObject({ conv_id: 1, message_seq: 1, server_msg_id: 's1', sender_user_id: 'alice', sender_device_id: null, state: 'acked', created_at: 100 });
      expect(open(f.key, acked.body_enc, aad.message({ convId: 1, seq: 1, sender: 'alice', ts: 100, serverMsgId: 's1' }))).toBe('history secret');
      const bubble = raw.prepare("SELECT * FROM messages WHERE local_id = 'c2'").get() as Record<string, unknown> & { body_enc: Uint8Array };
      expect(bubble).toMatchObject({ message_seq: null, server_msg_id: null, sender_user_id: 'alice', client_msg_id: 'c2', request_key: RK, state: 'pending', created_at: 101 });
      expect(open(f.key, bubble.body_enc, aad.outbox('c2', 1))).toBe('queued secret');
      expect(raw.prepare('SELECT op_id, conv_id, kind, state, attempts, next_retry_at, position, ts FROM client_outbox').all()).toEqual([{ op_id: 'c2', conv_id: 1, kind: 'send', state: 'pending', attempts: 0, next_retry_at: null, position: 0, ts: 101 }]);
      expect(raw.prepare('SELECT * FROM conversations').all()).toEqual([{ conv_id: 1, kind: null, title: null, last_msg_seq: 1, updated_at: 100 }]);
      expect(raw.prepare('SELECT * FROM read_state').all()).toEqual([{ conv_id: 1, user_id: 'alice', last_read_seq: 0 }]);
      expect(raw.prepare('SELECT * FROM conv_state').all()).toEqual([{ conv_id: 1, cursor: 1, last_seq: 1, read_seq: 0 }]);
      expect(raw.prepare("SELECT v FROM ids WHERE k = 'recentRequests'").get()).toEqual({ v: JSON.stringify([[RK, 'c2']]) });
      for (const t of ['conversation_members', 'message_reactions', 'sync_cursors', 'user_sync_cursor']) expect(count(raw, t)).toBe(0);
      expect(indexes(raw)).toEqual(V4_INDEXES);
    });
  });

  it('builds the same v4 database from a fresh file', () => {
    const f = fresh();
    openClose(f);
    withRaw(f.file, (raw) => {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 4 });
      expect(tables(raw)).toEqual(V4_TABLES);
      expect(indexes(raw)).toEqual(V4_INDEXES);
      // The only row is the canary written on first open.
      for (const t of V4_TABLES) expect(count(raw, t)).toBe(t === 'ids' ? 1 : 0);
      expect(raw.prepare('SELECT k FROM ids').all()).toEqual([{ k: 'canary' }]);
    });
  });

  it('changes nothing when opened again', () => {
    const f = fixture();
    openClose(f);
    const d1 = withRaw(f.file, dump);
    openClose(f);
    expect(withRaw(f.file, dump)).toEqual(d1);
  });

  it('serves the same port data after the upgrade', async () => {
    const f = fixture();
    const db = f.open();
    try {
      expect(db.load()).toEqual({ convs: [{ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 }], outbox: [{ clientMsgId: 'c2', convId: 1, body: 'queued secret', ts: 101, state: 'pending' }], lastClientId: 42, recentRequests: [[RK, 'c2']] });
      expect(db.messages('alice', { convId: 1, limit: 10 }).messages.map((m) => [m.seq, m.body, m.state])).toEqual([[1, 'history secret', 'sent'], [null, 'queued secret', 'pending']]);
      expect(db.conversations().items[0]).toMatchObject({ convId: 1, preview: 'history secret' });
      expect((await db.search('history')).hits).toHaveLength(1);
    } finally { db.close(); }
  });

  it('writes acked rows under the deterministic id and keeps pending bubbles in step with the outbox', () => {
    const f = fixture();
    const db = f.open();
    const raw = new DatabaseSync(f.file);
    try {
      db.appendPage({ convId: 1, messages: [{ convId: 1, seq: 2, serverMsgId: 's2', sender: 'alice', body: 'acked c2', ts: 102, clientMsgId: 'c2' }], meta: { convId: 1, cursor: 2, lastSeq: 2, readSeq: 2 } });
      expect(localIds(raw)).toEqual(['c2', 'm:1:1', 'm:1:2']);
      expect(raw.prepare('SELECT * FROM conversations').get()).toMatchObject({ last_msg_seq: 2, updated_at: 102 });
      expect(raw.prepare('SELECT last_read_seq FROM read_state').get()).toEqual({ last_read_seq: 2 });
      db.saveState({ convs: [{ convId: 1, cursor: 2, lastSeq: 2, readSeq: 2 }], outbox: [], lastClientId: 42, recentRequests: [[RK, 'c2']] });
      expect(localIds(raw)).toEqual(['m:1:1', 'm:1:2']);
      expect(count(raw, 'client_outbox')).toBe(0);
    } finally { raw.close(); db.close(); }
  });

  it('rolls back everything when the migration fails halfway (duplicate server_msg_id)', () => {
    const f = fixture((raw, key) => {
      raw.prepare('INSERT INTO messages VALUES (1,2,?,?,?,?,NULL,NULL,NULL)').run('s1', 'bob', seal(key, 'dup', aad.message({ convId: 1, seq: 2, sender: 'bob', ts: 102, serverMsgId: 's1' })), 102);
    });
    const d0 = withRaw(f.file, dump);
    expect(f.open).toThrow();
    withRaw(f.file, (raw) => {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 3 });
      expect(dump(raw)).toEqual(d0); // same tables, same rows, no messages_v4
    });
  });

  it('puts request_key on the acked row when an acked row and a pending bubble share a client_msg_id', () => {
    const f = fixture((raw, key) => {
      raw.prepare("INSERT INTO messages VALUES (1,2,?,?,?,?,NULL,NULL,'c2')").run('s2', 'alice', seal(key, 'acked c2', aad.message({ convId: 1, seq: 2, sender: 'alice', ts: 102, serverMsgId: 's2' })), 102);
    });
    openClose(f);
    withRaw(f.file, (raw) => {
      expect(raw.prepare('SELECT local_id, request_key FROM messages ORDER BY local_id').all()).toEqual([
        { local_id: 'c2', request_key: null },
        { local_id: 'm:1:1', request_key: null },
        { local_id: 'm:1:2', request_key: RK },
      ]);
    });
  });

  it('skips the request_key backfill when recentRequests is malformed', () => {
    const f = fixture(() => {}, { recentRequests: '{oops' });
    openClose(f);
    withRaw(f.file, (raw) => {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 4 });
      expect(raw.prepare('SELECT request_key FROM messages WHERE request_key IS NOT NULL').all()).toEqual([]);
      expect(raw.prepare("SELECT v FROM ids WHERE k = 'recentRequests'").get()).toEqual({ v: '{oops' });
    });
  });

  it('creates a conversations row for an outbox-only conversation', () => {
    const f = fixture((raw, key) => {
      raw.prepare('INSERT INTO outbox VALUES (?,9,?,103,\'pending\',NULL,NULL,1)').run('c9', seal(key, 'lonely', aad.outbox('c9', 9)));
    });
    openClose(f);
    withRaw(f.file, (raw) => {
      expect(raw.prepare('SELECT * FROM conversations WHERE conv_id = 9').get()).toEqual({ conv_id: 9, kind: null, title: null, last_msg_seq: 0, updated_at: null });
    });
  });
});
