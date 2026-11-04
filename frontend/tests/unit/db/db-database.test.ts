import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KeyMismatchError, openChatDatabase } from '../../../src/db/database';
import { aad } from '../../../src/db/aad';
import { seal } from '../../../src/db/crypto';
import { applySchema, SchemaError } from '../../../src/db/schema';
import { createLogger } from '../../../src/platform/logger';
import { MAX_DAL_CONVS, MAX_DAL_OUTBOX } from '../../../src/shared/limits';
import { ChatSnapshot, type StoredMessage } from '../../../src/shared/ipc/dal';

const sha = 'a'.repeat(64);

function msg(convId: number, seq: number, extra: Partial<StoredMessage> = {}): StoredMessage {
  return { convId, seq, serverMsgId: `s${seq}`, sender: 'bob', body: `body ${seq}`, ts: seq, ...extra };
}

// The original v1 DDL: this fixture must not acquire tables from the current migrator.
const V1_DDL = `
CREATE TABLE messages (conv_id INTEGER NOT NULL, seq INTEGER NOT NULL, server_msg_id TEXT NOT NULL, sender TEXT NOT NULL,
  body_enc BLOB NOT NULL, ts REAL NOT NULL, attachment_enc BLOB, media_id TEXT, client_msg_id TEXT, PRIMARY KEY (conv_id, seq)) WITHOUT ROWID;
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
      raw.prepare('INSERT INTO messages (conv_id, seq, server_msg_id, sender, body_enc, ts) VALUES (?, ?, ?, ?, ?, ?)')
        .run(1, 1, 's1', 'bob', seal(key, 'v1 history', aad.message(msg(1, 1))), 1);
      raw.prepare('INSERT INTO conv_state VALUES (?, ?, ?, ?)').run(1, 1, 3, 1);
      raw.prepare('INSERT INTO outbox (client_msg_id, conv_id, body_enc, ts, state, position) VALUES (?, ?, ?, ?, ?, ?)')
        .run('c1', 1, seal(key, 'v1 queued', aad.outbox('c1', 1)), 2, 'pending', 0);
      const putId = raw.prepare('INSERT INTO ids VALUES (?, ?)');
      putId.run('canary', seal(key, 'deskflow-db-canary-v1', 'deskflow:canary').toString('base64'));
      putId.run('lastClientId', '17');
      putId.run('recentRequests', '[["00000000-0000-4000-8000-000000000001","c1"]]');
    } finally { raw.close(); }
  }

  it('upgrades a real encrypted v1 file without changing history, outbox, cursors or IDs', () => {
    createV1();
    const upgraded = new DatabaseSync(file);
    try {
      applySchema(upgraded);
      expect(upgraded.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 });
    } finally { upgraded.close(); }
    for (let n = 0; n < 2; n++) {
      const db = open();
      try {
        expect(db.load()).toEqual({
          convs: [{ convId: 1, cursor: 1, lastSeq: 3, readSeq: 1 }],
          outbox: [{ clientMsgId: 'c1', convId: 1, body: 'v1 queued', ts: 2, state: 'pending' }],
          lastClientId: 17,
          recentRequests: [['00000000-0000-4000-8000-000000000001', 'c1']],
        });
        expect(db.messages('alice', { convId: 1, limit: 10 }).messages).toMatchObject([
          { seq: 1, body: 'v1 history', state: 'sent' },
          { seq: null, body: 'v1 queued', state: 'pending' },
        ]);
        expect(db.legacyDraftState()).toEqual({ complete: false });
      } finally { db.close(); }
    }
    const raw = new DatabaseSync(file);
    try {
      expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 });
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE name = 'messages_search_order'").get()).toEqual({ name: 'messages_search_order' });
    } finally { raw.close(); }
    expect(() => openChatDatabase({ file, key: randomBytes(32), log })).toThrow(KeyMismatchError);
  });

  it('applies the v2 migration on fresh files and preserves drafts on repeated opens', () => {
    const db = open();
    db.saveDraft(1, 'fresh');
    db.close();
    const again = open();
    try { expect(again.loadDraft(1)).toEqual({ text: 'fresh' }); }
    finally { again.close(); }
    const raw = new DatabaseSync(file);
    try { expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 }); }
    finally { raw.close(); }
  });

  it('rolls back an interrupted v2 migration and keeps the v1 file retryable', () => {
    createV1();
    const raw = new DatabaseSync(file);
    raw.exec('CREATE TABLE draft_migration (blocker INTEGER)');
    expect(() => open()).toThrow();
    expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE name IN ('drafts', 'draft_tombstones', 'messages_search_order')").all()).toEqual([]);
    expect(raw.prepare('SELECT seq FROM messages').all()).toEqual([{ seq: 1 }]);
    raw.exec('DROP TABLE draft_migration');
    raw.close();
    const retry = open();
    try { expect(retry.load().lastClientId).toBe(17); }
    finally { retry.close(); }
  });

  it('opens empty: load() is empty and the file is WAL mode', () => {
    const db = open();
    expect(db.load()).toEqual({ convs: [], outbox: [], lastClientId: 0, recentRequests: [] });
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
    expect(raw.prepare('SELECT seq FROM messages ORDER BY seq').all()).toEqual([{ seq: 1 }]);
    raw.close();

    const again = open();
    expect(again.appendPage({ convId: 1, messages: [msg(1, 5), msg(1, 5, { ts: 1e15 })], meta: { convId: 1, cursor: 5, lastSeq: 5, readSeq: 0 } })).toBe(1);
    expect(again.load().convs[0]?.cursor).toBe(5);
    again.close();
  });

  it('saveState replaces the outbox in order and round-trips lastClientId and recentRequests', () => {
    const db = open();
    const snap: ChatSnapshot = {
      convs: [{ convId: 2, cursor: 4, lastSeq: 4, readSeq: 3 }],
      outbox: [
        { clientMsgId: 'c-b', convId: 2, body: 'second-sent-first', ts: 1, state: 'pending' },
        { clientMsgId: 'c-a', convId: 2, body: 'a', ts: 2, state: 'uploading', attachment: { path: '/p/f.png', name: 'f.png', size: 3, mime: 'image/png' } },
      ],
      lastClientId: 77,
      recentRequests: [[randomUUID(), 'c-a']],
    };
    db.saveState(snap);
    expect(db.load()).toEqual(snap);
    const next: ChatSnapshot = { ...snap, outbox: [snap.outbox[1]!], lastClientId: 78, recentRequests: [] };
    db.saveState(next);
    expect(db.load()).toEqual(next);
    db.close();
    const reopened = open();
    expect(reopened.load()).toEqual(next);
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
    db.saveState({
      convs: [{ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 }],
      outbox: [{ clientMsgId: 'c1', convId: 1, body: 'x', ts: 1, state: 'pending', attachment: { path: '/Users/x/secret-dir/f.png', name: 'f.png', size: 1, mime: 'image/png' } }],
      lastClientId: 1,
      recentRequests: [],
    });
    db.checkpoint();
    db.close();
    const bytes = readFileSync(file);
    for (const s of ['secret-phrase-7', 'photo-name.png', '/Users/x/secret-dir/f.png']) expect(bytes.includes(s)).toBe(false);
    expect(bytes.includes(mediaId)).toBe(true);
  });

  it('mediaInfo finds a stored attachment, then an outbox entry with mediaId and sha256, else null', () => {
    const db = open();
    const stored = { mediaId: randomUUID(), name: 'a.png', size: 5, mime: 'image/png', sha256: sha };
    const queued = { mediaId: randomUUID(), name: 'b.png', size: 6, mime: 'image/png', sha256: 'b'.repeat(64) };
    const unhashed = { mediaId: randomUUID(), name: 'c.png', size: 7, mime: 'image/png' };
    db.appendPage({ convId: 1, messages: [msg(1, 1, { attachment: stored })], meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 } });
    db.saveState({
      convs: [],
      outbox: [
        { clientMsgId: 'q1', convId: 1, body: '', ts: 1, state: 'pending', attachment: { path: '/p/b.png', ...queued } },
        { clientMsgId: 'q2', convId: 1, body: '', ts: 2, state: 'uploading', attachment: { path: '/p/c.png', ...unhashed } },
      ],
      lastClientId: 0,
      recentRequests: [],
    });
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

  it('load skips an outbox row that will not open, logs once, and keeps the rest', () => {
    const db = open();
    db.saveState({
      convs: [],
      outbox: [
        { clientMsgId: 'bad1', convId: 1, body: 'one', ts: 1, state: 'pending' },
        { clientMsgId: 'good', convId: 1, body: 'two', ts: 2, state: 'pending' },
        { clientMsgId: 'bad2', convId: 1, body: 'three', ts: 3, state: 'pending' },
      ],
      lastClientId: 5,
      recentRequests: [],
    });
    db.close();
    tamper('UPDATE outbox SET body_enc = zeroblob(40) WHERE client_msg_id = ?', 'bad1');
    tamper('UPDATE outbox SET body_enc = zeroblob(40) WHERE client_msg_id = ?', 'bad2');
    const again = open();
    const snap = again.load();
    expect(snap.outbox.map((e) => e.clientMsgId)).toEqual(['good']);
    expect(snap.lastClientId).toBe(5);
    const events = unreadable();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ table: 'outbox', skipped: 2 });
    again.close();
  });

  it('load skips an outbox row whose attachment is moved to another entry', () => {
    const db = open();
    const att = { path: '/p/f.png', name: 'f.png', size: 3, mime: 'image/png' };
    db.saveState({
      convs: [],
      outbox: [
        { clientMsgId: 'a', convId: 1, body: 'a', ts: 1, state: 'pending', attachment: att },
        { clientMsgId: 'b', convId: 1, body: 'b', ts: 2, state: 'pending' },
      ],
      lastClientId: 0,
      recentRequests: [],
    });
    db.close();
    const raw = new DatabaseSync(file);
    raw.exec("UPDATE outbox SET attachment_enc = (SELECT attachment_enc FROM outbox WHERE client_msg_id = 'a') WHERE client_msg_id = 'b'");
    raw.close();
    const again = open();
    expect(again.load().outbox.map((e) => e.clientMsgId)).toEqual(['a']);
    expect(unreadable()).toHaveLength(1);
    again.close();
  });

  it('load falls back to no recent requests when that row is corrupt, and logs once', () => {
    const db = open();
    db.saveState({ convs: [], outbox: [], lastClientId: 9, recentRequests: [[randomUUID(), 'c1']] });
    db.close();
    tamper("UPDATE ids SET v = 'not json' WHERE k = 'recentRequests'");
    const again = open();
    expect(again.load()).toEqual({ convs: [], outbox: [], lastClientId: 9, recentRequests: [] });
    expect(unreadable()).toHaveLength(1);
    again.close();
  });

  it('mediaInfo treats an attachment that will not open as not found, falls through to the next source, and logs once', () => {
    const db = open();
    const mediaId = randomUUID();
    const info = { mediaId, name: 'a.png', size: 5, mime: 'image/png', sha256: sha };
    db.appendPage({ convId: 1, messages: [msg(1, 1, { attachment: info })], meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 } });
    db.saveState({
      convs: [],
      outbox: [{ clientMsgId: 'q', convId: 1, body: '', ts: 1, state: 'pending', attachment: { path: '/p/a.png', ...info } }],
      lastClientId: 0,
      recentRequests: [],
    });
    db.close();
    tamper('UPDATE messages SET attachment_enc = zeroblob(40) WHERE conv_id = 1 AND seq = ?', '1');
    const again = open();
    expect(again.mediaInfo(mediaId)).toEqual(info);
    expect(unreadable()).toHaveLength(1);
    again.close();

    tamper('UPDATE outbox SET attachment_enc = zeroblob(40) WHERE client_msg_id = ?', 'q');
    lines = [];
    const last = open();
    expect(last.mediaInfo(mediaId)).toBeNull();
    expect(unreadable()).toHaveLength(2);
    last.close();
    expect(lines.join('\n')).not.toMatch(/open failed|secret/);
  });

  it('load skips an outbox row with a bad state or ts, and a conv_state row with bad numbers, one log line per table', () => {
    const db = open();
    db.saveState({
      convs: [
        { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 },
        { convId: 2, cursor: 1, lastSeq: 1, readSeq: 0 },
      ],
      outbox: [
        { clientMsgId: 'bogus', convId: 1, body: 'a', ts: 1, state: 'pending' },
        { clientMsgId: 'badts', convId: 1, body: 'b', ts: 2, state: 'pending' },
        { clientMsgId: 'good', convId: 1, body: 'c', ts: 3, state: 'pending' },
      ],
      lastClientId: 4,
      recentRequests: [],
    });
    db.close();
    tamper("UPDATE outbox SET state = 'bogus' WHERE client_msg_id = ?", 'bogus');
    tamper("UPDATE outbox SET ts = 'x' WHERE client_msg_id = ?", 'badts');
    tamper('UPDATE conv_state SET cursor = -3 WHERE conv_id = 2');
    const again = open();
    const snap = again.load();
    expect(ChatSnapshot.safeParse(snap).success).toBe(true);
    expect(snap.outbox.map((e) => e.clientMsgId)).toEqual(['good']);
    expect(snap.convs.map((c) => c.convId)).toEqual([1]);
    expect(unreadable().map((e) => e['table']).sort()).toEqual(['conv_state', 'outbox']);
    again.close();
  });

  it('load falls back to 0 for a corrupt lastClientId and logs once', () => {
    const db = open();
    db.saveState({ convs: [], outbox: [], lastClientId: 9, recentRequests: [] });
    db.close();
    tamper("UPDATE ids SET v = 'NaN' WHERE k = 'lastClientId'");
    const again = open();
    expect(again.load().lastClientId).toBe(0);
    expect(unreadable()).toHaveLength(1);
    again.close();
  });

  it('mediaInfo skips a record whose mediaId is not the one asked for', () => {
    const db = open();
    const real = randomUUID();
    const info = { mediaId: real, name: 'a.png', size: 5, mime: 'image/png', sha256: sha };
    db.appendPage({ convId: 1, messages: [msg(1, 1, { attachment: info })], meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 } });
    db.close();
    const other = randomUUID();
    tamper('UPDATE messages SET media_id = ? WHERE seq = 1', other);
    const again = open();
    expect(again.mediaInfo(other)).toBeNull();
    expect(unreadable()).toHaveLength(1);
    again.close();
  });

  it('a sealed body is bound to its row: an edited sender or time, or a body moved between rows or tables, is skipped and logged, never shown', () => {
    const db = open();
    db.appendPage({ convId: 1, messages: [msg(1, 1), msg(1, 2), msg(1, 3)], meta: { convId: 1, cursor: 3, lastSeq: 3, readSeq: 0 } });
    db.saveState({ convs: [], outbox: [{ clientMsgId: '1:2', convId: 1, body: 'queued', ts: 5, state: 'pending' }], lastClientId: 0, recentRequests: [] });
    db.close();
    const raw = new DatabaseSync(file);
    raw.prepare('UPDATE messages SET sender = ? WHERE seq = 1').run('mallory');
    raw.prepare('UPDATE messages SET ts = ? WHERE seq = 2').run(999);
    const stolen = raw.prepare('SELECT body_enc FROM messages WHERE seq = 3').get() as { body_enc: Uint8Array };
    raw.prepare('UPDATE outbox SET body_enc = ? WHERE client_msg_id = ?').run(stolen.body_enc, '1:2');
    raw.close();
    const again = open();
    expect(again.messages('bob', { convId: 1, limit: 10 }).messages.map((m) => m.seq)).toEqual([3]);
    expect(again.load().outbox).toEqual([]);
    expect(unreadable().map((l) => [l['table'], l['skipped']])).toEqual([
      ['messages', 3],
      ['outbox', 1],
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
    tamper("DELETE FROM ids WHERE k = 'canary'");
    expect(() => openChatDatabase({ file, key: randomBytes(32), log })).toThrow(KeyMismatchError);
    const raw = new DatabaseSync(file);
    expect(raw.prepare("SELECT 1 FROM ids WHERE k = 'canary'").get()).toBeUndefined();
    raw.close();
    open().close();
  });

  it('a database with no rows and no canary gets a canary under the key that opened it', () => {
    open().close();
    tamper("DELETE FROM ids WHERE k = 'canary'");
    open().close();
    expect(() => openChatDatabase({ file, key: randomBytes(32), log })).toThrow(KeyMismatchError);
  });

  it('load() reads at most MAX_DAL_CONVS conversations and MAX_DAL_OUTBOX outbox rows and logs db.load_capped when it cut', () => {
    open().close();
    const raw = new DatabaseSync(file);
    raw.exec('BEGIN');
    const conv = raw.prepare('INSERT INTO conv_state (conv_id, cursor, last_seq, read_seq) VALUES (?, 0, 0, 0)');
    for (let i = 1; i <= MAX_DAL_CONVS + 3; i++) conv.run(i);
    const ob = raw.prepare('INSERT INTO outbox (client_msg_id, conv_id, body_enc, ts, state, attachment_enc, media_id, position) VALUES (?, 1, zeroblob(40), 1, ?, NULL, NULL, ?)');
    for (let i = 0; i < MAX_DAL_OUTBOX + 3; i++) ob.run(`c${i}`, 'pending', i);
    raw.exec('COMMIT');
    raw.close();
    const db = open();
    const snap = db.load();
    expect(snap.convs).toHaveLength(MAX_DAL_CONVS);
    const capped = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l['event'] === 'db.load_capped');
    expect(capped.map((l) => l['table']).sort()).toEqual(['conv_state', 'outbox']);
    db.close();
  });

  it('refuses to open a file whose user_version is newer', () => {
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA user_version = 99');
    raw.close();
    expect(open).toThrow(SchemaError);
  });

  it('migrateBegin empties messages, conv_state, outbox and ids but keeps the canary', () => {
    const db = open();
    db.appendPage({ convId: 1, messages: [msg(1, 1)], meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 } });
    db.saveState({
      convs: [{ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 }],
      outbox: [{ clientMsgId: 'c1', convId: 1, body: 'x', ts: 1, state: 'pending' }],
      lastClientId: 5,
      recentRequests: [],
    });
    db.migrateBegin();
    db.close();
    const raw = new DatabaseSync(file);
    expect(raw.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 0 });
    expect(raw.prepare('SELECT COUNT(*) AS n FROM conv_state').get()).toEqual({ n: 0 });
    expect(raw.prepare('SELECT COUNT(*) AS n FROM outbox').get()).toEqual({ n: 0 });
    expect(raw.prepare('SELECT k FROM ids ORDER BY k').all()).toEqual([{ k: 'canary' }, { k: 'migrating' }]);
    raw.close();
    open().close();
  });

  it('migrateAppend twice with the same rows stores them once', () => {
    const db = open();
    expect(db.migrateAppend([msg(1, 1), msg(1, 2, { attachment: { mediaId: randomUUID(), name: 'a.png', size: 1, mime: 'image/png', sha256: sha } })])).toBe(2);
    expect(db.migrateAppend([msg(1, 1), msg(1, 2)])).toBe(0);
    expect(db.load().convs).toEqual([{ convId: 1, cursor: 2, lastSeq: 2, readSeq: 0 }]);
    db.close();
    const raw = new DatabaseSync(file);
    expect(raw.prepare('SELECT seq FROM messages ORDER BY seq').all()).toEqual([{ seq: 1 }, { seq: 2 }]);
    raw.close();
  });

  it('migrateFinish lowers a cursor that claims a seq it never stored, and reports it in clamped', () => {
    const db = open();
    db.migrateBegin();
    db.migrateAppend([msg(1, 1), msg(1, 2), msg(1, 4), msg(2, 1), msg(2, 2), msg(3, 2), msg(4, 1)]);
    const result = db.migrateFinish({
      convs: [
        { convId: 1, cursor: 4, lastSeq: 4, readSeq: 1 },
        { convId: 2, cursor: 2, lastSeq: 2, readSeq: 0 },
        { convId: 3, cursor: 2, lastSeq: 1, readSeq: 0 },
        { convId: 4, cursor: 9, lastSeq: 3, readSeq: 0 },
        { convId: 5, cursor: 3, lastSeq: 3, readSeq: 0 },
      ],
      outbox: [],
      lastClientId: 7,
      recentRequests: [],
    });
    expect(result).toEqual({ convs: 5, messages: 7, clamped: 4 });
    expect(db.load().convs).toEqual([
      { convId: 1, cursor: 2, lastSeq: 4, readSeq: 1 },
      { convId: 2, cursor: 2, lastSeq: 2, readSeq: 0 },
      { convId: 3, cursor: 0, lastSeq: 1, readSeq: 0 },
      { convId: 4, cursor: 1, lastSeq: 3, readSeq: 0 },
      { convId: 5, cursor: 0, lastSeq: 3, readSeq: 0 },
    ]);
    expect(db.load().lastClientId).toBe(7);
    db.close();
  });

  it('migrateFinish with duplicate outbox clientMsgIds throws and commits nothing', () => {
    const db = open();
    db.migrateBegin();
    db.migrateAppend([msg(1, 1)]);
    const entry = { clientMsgId: 'dup', convId: 1, body: 'x', ts: 1, state: 'pending' as const };
    expect(() =>
      db.migrateFinish({ convs: [{ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 }], outbox: [entry, entry], lastClientId: 3, recentRequests: [] }),
    ).toThrow();
    expect(db.load()).toEqual({ convs: [{ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 }], outbox: [], lastClientId: 0, recentRequests: [] });
    expect(db.hasData()).toBe(false);
    db.close();
  });

  it('rows landed by migrateAppend are listed and readable before migrateFinish, and finish replaces the provisional meta', () => {
    const db = open();
    db.migrateBegin();
    db.migrateAppend([msg(1, 1), msg(1, 2), msg(2, 1)]);
    expect(db.conversations().items.map((c) => [c.convId, c.lastSeq, c.preview])).toEqual([
      [1, 2, 'body 2'],
      [2, 1, 'body 1'],
    ]);
    expect(db.messages('bob', { convId: 1, limit: 10 }).messages.map((m) => m.seq)).toEqual([1, 2]);
    db.migrateAppend([msg(1, 3), msg(1, 5)]);
    expect(db.load().convs).toContainEqual({ convId: 1, cursor: 3, lastSeq: 5, readSeq: 0 });
    expect(db.messages('bob', { convId: 1, limit: 10 }).messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    db.migrateAppend([msg(1, 4)]);
    expect(db.load().convs).toContainEqual({ convId: 1, cursor: 5, lastSeq: 5, readSeq: 0 });
    db.migrateAppend([msg(3, 2)]);
    expect(db.load().convs).toContainEqual({ convId: 3, cursor: 0, lastSeq: 2, readSeq: 0 });
    db.migrateFinish({
      convs: [{ convId: 1, cursor: 5, lastSeq: 7, readSeq: 4 }],
      outbox: [],
      lastClientId: 0,
      recentRequests: [],
    });
    expect(db.conversations().items.find((c) => c.convId === 1)).toMatchObject({ lastSeq: 7, readSeq: 4, unread: 3 });
    db.close();
  });

  it('hasData is true for a store with rows, false for an empty one and for one that is mid-migration', () => {
    const db = open();
    expect(db.hasData()).toBe(false);
    db.migrateBegin();
    db.migrateAppend([msg(1, 1)]);
    expect(db.hasData()).toBe(false);
    db.migrateFinish({ convs: [{ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 }], outbox: [], lastClientId: 0, recentRequests: [] });
    expect(db.hasData()).toBe(true);
    db.close();
    expect(open().hasData()).toBe(true);
    const outboxOnly = openChatDatabase({ file: join(dir, 'other.db'), key, log });
    outboxOnly.saveState({ convs: [], outbox: [{ clientMsgId: 'c1', convId: 1, body: 'x', ts: 1, state: 'pending' }], lastClientId: 1, recentRequests: [] });
    expect(outboxOnly.hasData()).toBe(true);
    outboxOnly.close();
  });
});
