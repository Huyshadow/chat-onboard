import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { aad } from '../../../src/db/adapters/crypto/aad';
import { seal } from '../../../src/db/adapters/crypto/crypto';
import { openChatDatabase, type ChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { createLogger } from '../../../src/platform/logger';
import { dalAppendPage, type StoredMessage } from '../../../src/shared/ipc/dal';

describe('encrypted local message search', () => {
  let dir: string;
  let file: string;
  let key: Buffer;
  let opened: ChatDatabase[];
  let lines: string[];
  const open = () => {
    const db = openChatDatabase({ file, key, log: createLogger([(line) => lines.push(line)]) });
    opened.push(db);
    return db;
  };
  const close = (db: ChatDatabase) => {
    db.close();
    opened.splice(opened.indexOf(db), 1);
  };
  const edit = (work: (raw: DatabaseSync) => void) => {
    const raw = new DatabaseSync(file);
    try { work(raw); }
    finally { raw.close(); }
  };
  const warnings = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line['level'] === 'warn');
  const seed = (db: ChatDatabase, convId: number, count: number, body: (seq: number) => string, ts = (seq: number) => seq) => {
    for (let start = 1; start <= count; start += 200) {
      const messages: StoredMessage[] = Array.from({ length: Math.min(200, count - start + 1) }, (_, i) => {
        const seq = start + i;
        return { convId, serverId: seq, sender: 'alice', serverMsgId: `m${convId}-${seq}`, body: body(seq), ts: ts(seq) };
      });
      db.appendPage(dalAppendPage.request.parse({ convId, messages, meta: { convId, cursor: count, lastSeq: count, readSeq: 0 } }));
    }
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chat-search-'));
    file = join(dir, 'chat.db');
    key = randomBytes(32);
    opened = [];
    lines = [];
  });
  afterEach(() => {
    opened.forEach((db) => db.close());
    rmSync(dir, { recursive: true, force: true });
  });

  it('finds accented all-word matches across accepted history and unopened conversations, excluding unsent rows', async () => {
    const db = open();
    seed(db, 1, 449, (seq) => seq === 1 ? 'Tiếng Việt rất đẹp' : seq === 2 ? 'tieng alone' : seq === 3 ? 'viet alone' : 'other text', (seq) => 1000 + seq);
    seed(db, 2, 1, () => 'VIỆT và TIẾNG', () => 2000);
    db.writeBatch([{ op: 'saveUnsent', row: { convId: 3, clientMsgId: '1', body: 'tieng VIET only-in-outbox', ts: 3000, status: 'pending', attempts: 0 } }]);
    expect((await db.search('tieng VIET')).hits.map((h) => [h.convId, h.seq])).toEqual([[2, 1], [1, 1]]);
    expect((await db.search('   ')).hits).toEqual([]);
    expect((await db.search('only-in-outbox')).hits).toEqual([]);
  });

  it('caps equal-timestamp matches at 50 with descending conversation and sequence ties', async () => {
    const db = open();
    seed(db, 1, 30, () => 'match', () => 100);
    seed(db, 2, 30, () => 'match', () => 100);
    const { hits } = await db.search('match');
    expect(hits).toHaveLength(50);
    expect(hits.slice(0, 3).map((h) => [h.convId, h.seq])).toEqual([[2, 30], [2, 29], [2, 28]]);
    expect(hits.slice(28, 33).map((h) => [h.convId, h.seq])).toEqual([[2, 2], [2, 1], [1, 30], [1, 29], [1, 28]]);
    expect(hits.at(-1)).toEqual({ convId: 1, seq: 11, sender: 'alice', body: 'match', ts: 100 });
  });

  it('advances past unreadable page tails and aggregates corrupt ciphertext and invalid hit metadata', async () => {
    const db = open();
    seed(db, 1, 449, () => 'private matching body');
    edit((raw) => {
      raw.exec('UPDATE messages SET body_enc = zeroblob(40) WHERE server_id > 1');
      // Authenticated ciphertext still needs schema validation before becoming a hit.
      const invalid = { convId: 0, serverId: 1, sender: 'alice', serverMsgId: 'invalid', body: 'private matching body', ts: 1000 };
      raw.prepare("INSERT INTO messages (conv_id, server_id, sender, sender_device_id, client_msg_id, status, server_msg_id, body_enc, ts) VALUES (?, ?, ?, '', '~invalid', 'sent', ?, ?, ?)")
        .run(invalid.convId, invalid.serverId, invalid.sender, invalid.serverMsgId, seal(key, invalid.body, aad.message(invalid)), invalid.ts);
    });
    expect((await db.search('matching')).hits).toEqual([{ convId: 1, seq: 1, sender: 'alice', body: 'private matching body', ts: 1 }]);
    expect(warnings()).toEqual([{ ts: expect.any(String), level: 'warn', event: 'db.row_unreadable', table: 'messages', skipped: 449 }]);
    expect(lines.join('\n')).not.toContain('private matching body');
  });

  it('returns a blank query without reading the messages table', async () => {
    const db = open();
    edit((raw) => raw.exec('DROP TABLE messages'));
    expect(await db.search(' \t\n ')).toEqual({ hits: [] });
    await expect(db.search('nonblank')).rejects.toThrow('no such table');
  });

  it('lets a normal message read finish before a 2,000-row no-match search settles', async () => {
    const db = open();
    seed(db, 1, 2000, () => 'ordinary history');
    const order: string[] = [];
    const started = performance.now();
    const search = db.search('absent').then((result) => {
      order.push('search');
      return result;
    });
    const read = new Promise<void>((resolve) => setImmediate(() => {
      expect(db.messages('alice', { convId: 1, limit: 1 }).messages[0]?.seq).toBe(2000);
      order.push('read');
      resolve();
    }));
    expect(await search).toEqual({ hits: [] });
    await read;
    expect(order).toEqual(['read', 'search']);
    console.info(`search diagnostic: 2,000 no-match rows took ${(performance.now() - started).toFixed(1)} ms; normal read finished first`);
  });

  it('rejects an already-aborted caller without scanning', async () => {
    const db = open();
    seed(db, 1, 1, () => 'matching');
    const caller = new AbortController();
    caller.abort();
    await expect(db.search('matching', caller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('stops subsequent pages when the caller aborts while yielded', async () => {
    const db = open();
    seed(db, 1, 450, () => 'ordinary history');
    edit((raw) => raw.exec('UPDATE messages SET body_enc = zeroblob(40)'));
    const caller = new AbortController();
    setImmediate(() => caller.abort());
    await expect(db.search('absent', caller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(warnings()).toEqual([expect.objectContaining({ event: 'db.row_unreadable', skipped: 200 })]);
  });

  it('cancels a yielded search before close and leaves a newly opened database usable', async () => {
    const db = open();
    seed(db, 1, 2000, () => 'old history');
    setImmediate(() => {
      close(db);
      const replacement = open();
      seed(replacement, 2, 1, () => 'new account message', () => 3000);
    });
    await expect(db.search('absent')).rejects.toMatchObject({ name: 'AbortError' });
    const replacement = opened[0]!;
    expect((await replacement.search('new account')).hits.map((hit) => [hit.convId, hit.seq])).toEqual([[2, 1]]);
    expect(replacement.messages('alice', { convId: 2, limit: 1 }).messages[0]?.body).toBe('new account message');
    await expect(db.search('new account')).rejects.toMatchObject({ name: 'AbortError' });
  });
});
