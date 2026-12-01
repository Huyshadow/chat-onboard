import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KeyMismatchError, openChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { aad } from '../../../src/db/adapters/crypto/aad';
import { seal } from '../../../src/db/adapters/crypto/crypto';
import { applySchema, SchemaError } from '../../../src/db/adapters/sqlite/schema';
import { createLogger } from '../../../src/platform/logger';
import { MAX_DAL_CONVS, MAX_DAL_UNSENT } from '../../../src/shared/limits';
import { ChatSnapshot, type StoredMessage, type UnsentRow } from '../../../src/shared/ipc/dal';

const sha = 'a'.repeat(64);

function msg(convId: number, seq: number, extra: Partial<StoredMessage> = {}): StoredMessage {
  return { convId, serverId: seq, serverMsgId: `s${seq}`, sender: 'bob', body: `body ${seq}`, ts: seq, ...extra };
}

/** One of my unsent rows (schema v8: a `messages` row with no server_id). */
function unsent(clientMsgId: string, extra: Partial<UnsentRow> = {}): UnsentRow {
  return { clientMsgId, convId: 1, body: `queued ${clientMsgId}`, ts: 1, status: 'pending', attempts: 0, ...extra };
}

// The original v1 DDL: this fixture must not acquire tables from the current migrator.
// Post-rename shaped; real pre-v7 DBs are wiped in Task 5.
const V1_DDL = `
CREATE TABLE messages (conv_id INTEGER NOT NULL, server_id INTEGER NOT NULL, server_msg_id TEXT NOT NULL, sender TEXT NOT NULL,
  body_enc BLOB NOT NULL, ts REAL NOT NULL, attachment_enc BLOB, media_id TEXT, client_msg_id TEXT, PRIMARY KEY (conv_id, server_id)) WITHOUT ROWID;
CREATE INDEX messages_media ON messages (media_id) WHERE media_id IS NOT NULL;
CREATE TABLE conv_state (conv_id INTEGER PRIMARY KEY, cursor INTEGER NOT NULL, last_seq INTEGER NOT NULL, read_seq INTEGER NOT NULL);
CREATE TABLE outbox (client_msg_id TEXT PRIMARY KEY, conv_id INTEGER NOT NULL, body_enc BLOB NOT NULL, ts REAL NOT NULL,
  state TEXT NOT NULL, attachment_enc BLOB, media_id TEXT, position INTEGER NOT NULL);
CREATE TABLE ids (k TEXT PRIMARY KEY, v TEXT NOT NULL);
PRAGMA user_version = 1;
`;

describe('chat database', () => {
  let dir: string;
  let file: string;
  const key = randomBytes(32);
  let lines: string[] = [];
  const log = createLogger([(line) => lines.push(line)]);
  const unreadable = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l['event'] === 'db.row_unreadable');
  const open = () => openChatDatabase({ file, key, log });
  const saveUnsent = (db: ReturnType<typeof open>, rows: UnsentRow[]) => db.writeBatch(rows.map((row) => ({ op: 'saveUnsent' as const, row })));

  beforeEach(() => {
    lines = [];
    dir = mkdtempSync(join(tmpdir(), 'deskflow-db-'));
    file = join(dir, 'chat.db');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function createV1(): void {
    const raw = new DatabaseSync(file);
    try {
      raw.exec(V1_DDL);
      raw.prepare('INSERT INTO messages (conv_id, server_id, server_msg_id, sender, body_enc, ts) VALUES (?, ?, ?, ?, ?, ?)')
        .run(1, 1, 's1', 'bob', seal(key, 'v1 history', aad.message(msg(1, 1))), 1);
      raw.prepare('INSERT INTO conv_state VALUES (?, ?, ?, ?)').run(1, 1, 3, 1);
      raw.prepare('INSERT INTO outbox (client_msg_id, conv_id, body_enc, ts, state, position) VALUES (?, ?, ?, ?, ?, ?)')
        .run('c1', 1, seal(key, 'v1 queued', JSON.stringify(['outbox', 'c1', 1])), 2, 'pending', 0);
      const putId = raw.prepare('INSERT INTO ids VALUES (?, ?)');
      putId.run('canary', seal(key, 'deskflow-db-canary-v1', 'deskflow:canary').toString('base64'));
      putId.run('lastClientId', '17');
      putId.run('recentRequests', '[["00000000-0000-4000-8000-000000000001","c1"]]');
    } finally { raw.close(); }
  }

  // v1 ERD: any older file is wiped, never migrated (the server is the source of truth).
  it('wipes a real encrypted v1 file and rebuilds the v8 tables empty', () => {
    createV1();
    const wiped = new DatabaseSync(file);
    try {
      applySchema(wiped);
      expect(wiped.prepare('PRAGMA user_version').get()).toEqual({ user_version: 8 });
      for (const table of ['messages', 'conv_state', 'file_meta']) expect(wiped.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    } finally { wiped.close(); }
    for (let n = 0; n < 2; n++) {
      const db = open();
      try {
        expect(db.load()).toEqual({ convs: [] });
        expect(db.loadUnsent()).toEqual([]);
        expect(db.maxClientMsgId()).toBe('');
        expect(db.messages('alice', { convId: 1, limit: 10 }).messages).toEqual([]);
      } finally { db.close(); }
    }
    const raw = new DatabaseSync(file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 8 });
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE name = 'messages_search_order'").get()).toEqual({ name: 'messages_search_order' });
    } finally { raw.close(); }
  });

  it('keeps a v8 file as it is on reopen: nothing is wiped', () => {
    const db = open();
    db.saveDraft(1, 'fresh');
    db.appendPage({ convId: 1, messages: [msg(1, 1)], meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 } });
    db.close();
    const again = open();
    try {
      expect(again.loadDraft(1)).toEqual({ text: 'fresh' });
      expect(again.messages('alice', { convId: 1, limit: 10 }).messages).toMatchObject([{ seq: 1, body: 'body 1' }]);
    } finally { again.close(); }
    const raw = new DatabaseSync(file);
    try { expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 8 }); }
    finally { raw.close(); }
  });

  it('rolls back an interrupted wipe and keeps the old file as it was', () => {
    createV1();
    const raw = new DatabaseSync(file);
    // A view with a v8 table name makes CREATE TABLE fail after the old tables were dropped.
    raw.exec('CREATE VIEW account_store AS SELECT 1 AS x');
    expect(() => open()).toThrow();
    expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
    expect(raw.prepare('SELECT server_id FROM messages').all()).toEqual([{ server_id: 1 }]);
    expect(raw.prepare('SELECT client_msg_id FROM outbox').all()).toEqual([{ client_msg_id: 'c1' }]);
    raw.exec('DROP VIEW account_store');
    raw.close();
    const retry = open();
    try { expect([retry.loadUnsent(), retry.maxClientMsgId()]).toEqual([[], '']); }
    finally { retry.close(); }
  });

  it('opens empty: load() is empty and the file is WAL mode', () => {
    const db = open();
    expect(db.load()).toEqual({ convs: [] });
    expect(db.loadUnsent()).toEqual([]);
    db.close();
    const raw = new DatabaseSync(file);
    expect(raw.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    raw.close();
  });

  it('appendPage stores rows once and upserts the conv state it was given', () => {
    const db = open();
    const page = { convId: 1, messages: [msg(1, 1), msg(1, 2)], meta: { convId: 1, cursor: 2, lastSeq: 2, readSeq: 0 } };
    expect(db.appendPage(page)).toBe(2);
    expect(db.appendPage(page)).toBe(0);
    expect(db.appendPage({ ...page, messages: [msg(1, 2), msg(1, 3)], meta: { convId: 1, cursor: 3, lastSeq: 3, readSeq: 1 } })).toBe(1);
    expect(db.load().convs).toEqual([{ convId: 1, cursor: 3, lastSeq: 3, readSeq: 1 }]);
    db.close();
  });

  it('a page is all or nothing, and a duplicate seq inside one batch still commits', () => {
    const db = open();
    const before = { convId: 1, messages: [msg(1, 1)], meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 } };
    db.appendPage(before);
    const bad = { ...msg(1, 3), body: 42 } as unknown as StoredMessage;
    expect(() => db.appendPage({ convId: 1, messages: [msg(1, 2), bad], meta: { convId: 1, cursor: 9, lastSeq: 9, readSeq: 0 } })).toThrow();
    expect(db.load().convs).toEqual([{ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 }]);
    db.close();
    const raw = new DatabaseSync(file);
    expect(raw.prepare('SELECT server_id FROM messages ORDER BY server_id').all()).toEqual([{ server_id: 1 }]);
    raw.close();

    const again = open();
    expect(again.appendPage({ convId: 1, messages: [msg(1, 5), msg(1, 5, { ts: 1e15 })], meta: { convId: 1, cursor: 5, lastSeq: 5, readSeq: 0 } })).toBe(1);
    expect(again.load().convs[0]?.cursor).toBe(5);
    again.close();
  });

  it('saveState writes the conv state only; writeBatch keeps unsent rows (with their attachment path) and loadUnsent lists them by id', () => {
    const db = open();
    const snap: ChatSnapshot = { convs: [{ convId: 2, cursor: 4, lastSeq: 4, readSeq: 3 }] };
    db.saveState(snap);
    const rows = [unsent('10', { convId: 2, ts: 2, status: 'uploading', attachment: { path: '/p/f.png', name: 'f.png', size: 3, mime: 'image/png' } }), unsent('9', { convId: 2 })];
    saveUnsent(db, rows);
    expect(db.load()).toEqual(snap);
    expect(db.loadUnsent()).toEqual([rows[1], rows[0]]);
    db.writeBatch([{ op: 'deleteUnsent', clientMsgId: '9' }]);
    db.close();
    const reopened = open();
    expect(reopened.load()).toEqual(snap);
    expect(reopened.loadUnsent()).toEqual([rows[0]]);
    reopened.close();
  });

  it('bodies and attachment records are not in the file in the clear', () => {
    const db = open();
    const mediaId = randomUUID();
    db.appendPage({
      convId: 1,
      messages: [msg(1, 1, { body: 'secret-phrase-7', attachment: { mediaId, name: 'photo-name.png', size: 5, mime: 'image/png', sha256: sha } })],
      meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 },
    });
    saveUnsent(db, [unsent('1', { body: 'x', attachment: { path: '/Users/x/secret-dir/f.png', name: 'f.png', size: 1, mime: 'image/png' } })]);
    db.checkpoint();
    db.close();
    const bytes = readFileSync(file);
    for (const s of ['secret-phrase-7', 'photo-name.png', '/Users/x/secret-dir/f.png']) expect(bytes.includes(s)).toBe(false);
    expect(bytes.includes(mediaId)).toBe(true);
  });

  it('mediaInfo finds a stored attachment, then an unsent row with mediaId and sha256, else null', () => {
    const db = open();
    const stored = { mediaId: randomUUID(), name: 'a.png', size: 5, mime: 'image/png', sha256: sha };
    const queued = { mediaId: randomUUID(), name: 'b.png', size: 6, mime: 'image/png', sha256: 'b'.repeat(64) };
    const unhashed = { mediaId: randomUUID(), name: 'c.png', size: 7, mime: 'image/png' };
    db.appendPage({ convId: 1, messages: [msg(1, 1, { attachment: stored })], meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 } });
    saveUnsent(db, [
      unsent('1', { body: '', attachment: { path: '/p/b.png', ...queued } }),
      unsent('2', { body: '', ts: 2, status: 'uploading', attachment: { path: '/p/c.png', ...unhashed } }),
    ]);
    expect(db.mediaInfo(stored.mediaId)).toEqual(stored);
    expect(db.mediaInfo(queued.mediaId)).toEqual(queued);
    expect(db.mediaInfo(unhashed.mediaId)).toBeNull();
    expect(db.mediaInfo(randomUUID())).toBeNull();
    db.close();
  });

  function tamper(sql: string, ...args: string[]): void {
    const raw = new DatabaseSync(file);
    raw.prepare(sql).run(...args);
    raw.close();
  }

  it('loadUnsent skips a row that will not open, logs once, and keeps the rest; maxClientMsgId still counts its id', () => {
    const db = open();
    saveUnsent(db, [unsent('1'), unsent('2'), unsent('3')]);
    db.close();
    tamper('UPDATE messages SET body_enc = zeroblob(40) WHERE client_msg_id = ?', '1');
    tamper('UPDATE messages SET body_enc = zeroblob(40) WHERE client_msg_id = ?', '3');
    const again = open();
    expect(again.loadUnsent().map((e) => e.clientMsgId)).toEqual(['2']);
    expect(again.maxClientMsgId()).toBe('3');
    const events = unreadable();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ table: 'messages', skipped: 2 });
    again.close();
  });

  it('loadUnsent skips a row whose attachment is moved to another row', () => {
    const db = open();
    const att = { path: '/p/f.png', name: 'f.png', size: 3, mime: 'image/png' };
    saveUnsent(db, [unsent('1', { attachment: att }), unsent('2')]);
    db.close();
    const raw = new DatabaseSync(file);
    raw.exec("UPDATE messages SET attachment_enc = (SELECT attachment_enc FROM messages WHERE client_msg_id = '1') WHERE client_msg_id = '2'");
    raw.close();
    const again = open();
    expect(again.loadUnsent().map((e) => e.clientMsgId)).toEqual(['1']);
    expect(unreadable()).toHaveLength(1);
    again.close();
  });

  it('mediaInfo treats an attachment that will not open as not found, falls through to the next source, and logs once', () => {
    const db = open();
    const mediaId = randomUUID();
    const info = { mediaId, name: 'a.png', size: 5, mime: 'image/png', sha256: sha };
    db.appendPage({ convId: 1, messages: [msg(1, 1, { attachment: info })], meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 } });
    saveUnsent(db, [unsent('7', { body: '', attachment: { path: '/p/a.png', ...info } })]);
    db.close();
    tamper('UPDATE messages SET attachment_enc = zeroblob(40) WHERE conv_id = 1 AND server_id = ?', '1');
    const again = open();
    expect(again.mediaInfo(mediaId)).toEqual(info);
    expect(unreadable()).toHaveLength(1);
    again.close();

    tamper('UPDATE messages SET attachment_enc = zeroblob(40) WHERE client_msg_id = ?', '7');
    lines = [];
    const last = open();
    expect(last.mediaInfo(mediaId)).toBeNull();
    expect(unreadable()).toHaveLength(2);
    last.close();
    expect(lines.join('\n')).not.toMatch(/open failed|secret/);
  });

  it('load and loadUnsent skip an unsent row with bad attempts or ts, and a conv_state row with bad numbers, one log line per table', () => {
    const db = open();
    db.saveState({
      convs: [
        { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 },
        { convId: 2, cursor: 1, lastSeq: 1, readSeq: 0 },
      ],
    });
    saveUnsent(db, [unsent('1'), unsent('2'), unsent('3')]);
    db.close();
    tamper('UPDATE messages SET attempts = -1 WHERE client_msg_id = ?', '1');
    tamper("UPDATE messages SET ts = 'x' WHERE client_msg_id = ?", '2');
    tamper('UPDATE conv_state SET cursor = -3 WHERE conv_id = 2');
    const again = open();
    const snap = again.load();
    expect(ChatSnapshot.safeParse(snap).success).toBe(true);
    expect(again.loadUnsent().map((e) => e.clientMsgId)).toEqual(['3']);
    expect(snap.convs.map((c) => c.convId)).toEqual([1]);
    expect(unreadable().map((e) => e['table']).sort()).toEqual(['conv_state', 'messages']);
    again.close();
  });

  it('mediaInfo skips a record whose mediaId is not the one asked for', () => {
    const db = open();
    const real = randomUUID();
    const info = { mediaId: real, name: 'a.png', size: 5, mime: 'image/png', sha256: sha };
    db.appendPage({ convId: 1, messages: [msg(1, 1, { attachment: info })], meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 } });
    db.close();
    const other = randomUUID();
    tamper('UPDATE messages SET media_id = ? WHERE server_id = 1', other);
    const again = open();
    expect(again.mediaInfo(other)).toBeNull();
    expect(unreadable()).toHaveLength(1);
    again.close();
  });

  it('a sealed body is bound to its row: an edited sender or time, or a body moved between sent and unsent rows, is skipped and logged, never shown', () => {
    const mine = () => openChatDatabase({ file, key, log, account: { userId: 'bob', deviceId: 'd1' } });
    const db = mine();
    db.appendPage({ convId: 1, messages: [msg(1, 1), msg(1, 2), msg(1, 3)], meta: { convId: 1, cursor: 3, lastSeq: 3, readSeq: 0 } });
    db.writeBatch([{ op: 'saveUnsent', row: unsent('12', { body: 'queued', ts: 5 }) }]);
    db.close();
    const raw = new DatabaseSync(file);
    raw.prepare('UPDATE messages SET sender = ? WHERE server_id = 1').run('mallory');
    raw.prepare('UPDATE messages SET ts = ? WHERE server_id = 2').run(999);
    const stolen = raw.prepare('SELECT body_enc FROM messages WHERE server_id = 3').get() as { body_enc: Uint8Array };
    raw.prepare('UPDATE messages SET body_enc = ? WHERE client_msg_id = ?').run(stolen.body_enc, '12');
    raw.close();
    const again = mine();
    expect(again.messages('bob', { convId: 1, limit: 10 }).messages.map((m) => m.seq)).toEqual([3]);
    expect(again.loadUnsent()).toEqual([]);
    expect(unreadable().map((l) => [l['table'], l['skipped']])).toEqual([
      ['messages', 3],
      ['messages', 1],
    ]);
    again.close();
  });

  it('a database made with one key refuses to open with another', () => {
    open().close();
    expect(() => openChatDatabase({ file, key: randomBytes(32), log })).toThrow(KeyMismatchError);
    open().close();
  });

  it('a database with sealed rows but no canary is checked before a canary is sealed: wrong key → KeyMismatchError', () => {
    const db = open();
    db.appendPage({ convId: 1, messages: [msg(1, 1)], meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 } });
    db.close();
    tamper("DELETE FROM file_meta WHERE k = 'canary'");
    expect(() => openChatDatabase({ file, key: randomBytes(32), log })).toThrow(KeyMismatchError);
    const raw = new DatabaseSync(file);
    expect(raw.prepare("SELECT 1 FROM file_meta WHERE k = 'canary'").get()).toBeUndefined();
    raw.close();
    open().close();
  });

  it('a database with no rows and no canary gets a canary under the key that opened it', () => {
    open().close();
    tamper("DELETE FROM file_meta WHERE k = 'canary'");
    open().close();
    expect(() => openChatDatabase({ file, key: randomBytes(32), log })).toThrow(KeyMismatchError);
  });

  it('load() reads at most MAX_DAL_CONVS conversations and loadUnsent MAX_DAL_UNSENT unsent rows, and each logs db.load_capped when it cut', () => {
    open().close();
    const raw = new DatabaseSync(file);
    raw.exec('BEGIN');
    const conv = raw.prepare('INSERT INTO conv_state (conv_id, cursor, last_seq, read_seq) VALUES (?, 0, 0, 0)');
    for (let i = 1; i <= MAX_DAL_CONVS + 3; i++) conv.run(i);
    const ob = raw.prepare("INSERT INTO messages (conv_id, sender, sender_device_id, client_msg_id, status, body_enc, ts) VALUES (1, '', '', ?, 'pending', zeroblob(40), 1)");
    for (let i = 0; i < MAX_DAL_UNSENT + 3; i++) ob.run(String(i));
    raw.exec('COMMIT');
    raw.close();
    const db = open();
    const snap = db.load();
    expect(snap.convs).toHaveLength(MAX_DAL_CONVS);
    expect(db.loadUnsent()).toEqual([]);
    const capped = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l['event'] === 'db.load_capped');
    expect(capped.map((l) => l['table']).sort()).toEqual(['conv_state', 'messages']);
    db.close();
  });

  it('refuses to open a file whose user_version is newer', () => {
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA user_version = 99');
    raw.close();
    expect(open).toThrow(SchemaError);
  });

});
