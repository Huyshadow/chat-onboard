import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CryptoError } from '../../../src/db/adapters/crypto/crypto';
import { openChatDatabase, type ChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { createLogger } from '../../../src/platform/logger';
import { MAX_CHAT_BODY } from '../../../src/shared/limits';

describe('encrypted chat drafts', () => {
  let dir: string;
  let file: string;
  let key: Buffer;
  let opened: ChatDatabase[];
  const log = createLogger([]);
  const open = (path = file, encryptionKey = key) => {
    const db = openChatDatabase({ file: path, key: encryptionKey, log });
    opened.push(db);
    return db;
  };
  const close = (db: ChatDatabase) => {
    db.close();
    opened.splice(opened.indexOf(db), 1);
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chat-drafts-'));
    file = join(dir, 'chat.db');
    key = randomBytes(32);
    opened = [];
  });
  afterEach(() => {
    opened.forEach((db) => db.close());
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps an encrypted draft after reopen without changing the unsent rows', () => {
    const db = open();
    db.writeBatch([{ op: 'saveUnsent', row: { convId: 1, clientMsgId: '1', body: 'submitted', ts: 1, status: 'pending', attempts: 0 } }]);
    const before = db.loadUnsent();
    expect(db.saveDraft(1, '  draft-secret-42\n')).toEqual({ saved: true });
    expect(db.loadUnsent()).toEqual(before);
    db.checkpoint();
    close(db);
    expect(readFileSync(file).includes('draft-secret-42')).toBe(false);
    const again = open();
    expect(again.loadDraft(1)).toEqual({ text: '  draft-secret-42\n' });
    expect(again.loadDraft(2)).toEqual({ text: '' });
  });

  it('preserves whitespace-only text and replaces an existing draft', () => {
    const db = open();
    db.saveDraft(1, 'first');
    db.saveDraft(1, ' \n\t ');
    expect(db.loadDraft(1)).toEqual({ text: ' \n\t ' });
  });

  it('keeps empty saves deleted across reopen and permits later typing', () => {
    const db = open();
    db.saveDraft(1, 'new draft');
    db.saveDraft(1, '');
    close(db);
    const again = open();
    expect(again.loadDraft(1)).toEqual({ text: '' });
    again.saveDraft(1, 'new typing');
    expect(again.loadDraft(1)).toEqual({ text: 'new typing' });
  });

  it('clears every draft durably without changing queued sends', () => {
    const db = open();
    db.writeBatch([{ op: 'saveUnsent', row: { convId: 1, clientMsgId: '1', body: 'submitted', ts: 1, status: 'pending', attempts: 0 } }]);
    const before = db.loadUnsent();
    db.saveDraft(1, 'draft'); db.saveDraft(2, 'other');
    db.clearDrafts();
    close(db);
    const again = open();
    expect(again.loadDraft(1)).toEqual({ text: '' });
    expect(again.loadDraft(2)).toEqual({ text: '' });
    expect(again.loadUnsent()).toEqual(before);
  });

  it('rejects swapped ciphertext instead of returning another conversation text', () => {
    const db = open();
    db.saveDraft(1, 'one');
    db.saveDraft(2, 'two');
    expect(db.loadDraft(2)).toEqual({ text: 'two' });
    const raw = new DatabaseSync(file);
    try { raw.exec('UPDATE drafts SET text_enc = (SELECT text_enc FROM drafts WHERE conv_id = 1) WHERE conv_id = 2'); }
    finally { raw.close(); }
    expect(() => db.loadDraft(2)).toThrow(CryptoError);
    expect(db.loadDraft(1)).toEqual({ text: 'one' });
  });

  it('raises a storage error for corrupt ciphertext instead of a successful empty load', () => {
    const db = open();
    db.saveDraft(1, 'secret');
    expect(db.loadDraft(1)).toEqual({ text: 'secret' });
    const raw = new DatabaseSync(file);
    try { raw.exec('UPDATE drafts SET text_enc = zeroblob(40)'); }
    finally { raw.close(); }
    expect(() => db.loadDraft(1)).toThrow(CryptoError);
  });

  it('isolates accounts in separate database files and keys', () => {
    const alice = open();
    const bob = open(join(dir, 'bob.db'), randomBytes(32));
    alice.saveDraft(1, 'alice draft');
    expect(bob.loadDraft(1)).toEqual({ text: '' });
    bob.saveDraft(1, 'bob draft');
    expect(alice.loadDraft(1)).toEqual({ text: 'alice draft' });
    expect(bob.loadDraft(1)).toEqual({ text: 'bob draft' });
  });

  it('accepts the text limit and rejects invalid draft inputs without replacing existing text', () => {
    const db = open();
    const text = 'x'.repeat(MAX_CHAT_BODY);
    db.saveDraft(1, text);
    expect(() => db.saveDraft(1, text + 'x')).toThrow();
    expect(() => db.saveDraft(0, 'bad id')).toThrow();
    expect(() => db.loadDraft(1.5)).toThrow();
    expect(db.loadDraft(1)).toEqual({ text });
  });
  // Gate 4: "safely accepted" is the pending row committed. Its insert drops the draft of the sent text in the same
  // transaction, so a crash leaves exactly one of the two: the draft (row not committed) or the row (draft gone).
  const pending = (body: string, clientMsgId = '1') => ({ op: 'saveUnsent' as const, row: { convId: 1, clientMsgId, body, ts: 1, status: 'pending' as const, attempts: 0 } });

  it('inserting the pending row deletes the draft of the sent text', () => {
    const db = open();
    db.saveDraft(1, '  hello \n');
    db.writeBatch([pending('hello')]);
    close(db);
    expect(open().loadDraft(1)).toEqual({ text: '' });
  });

  it('keeps a draft that is not the sent text (typed after Send) and other chats\' drafts', () => {
    const db = open();
    db.saveDraft(1, 'typed after send');
    db.saveDraft(2, 'hello');
    db.writeBatch([pending('hello')]);
    expect(db.loadDraft(1)).toEqual({ text: 'typed after send' });
    expect(db.loadDraft(2)).toEqual({ text: 'hello' });
  });

  it('a later save of an existing row (a status change) never deletes a draft', () => {
    const db = open();
    db.writeBatch([pending('hello')]);
    db.saveDraft(1, 'hello');
    db.writeBatch([{ op: 'saveUnsent', row: { ...pending('hello').row, status: 'failed' } }]);
    expect(db.loadDraft(1)).toEqual({ text: 'hello' });
  });

  it('a batch that fails keeps the draft (same transaction)', () => {
    const db = open();
    db.saveDraft(1, 'hello');
    expect(() => db.writeBatch([pending('hello'), { op: 'setStatus', clientMsgId: '1', status: 'bogus' as never }])).toThrow();
    expect(db.loadUnsent()).toEqual([]);
    expect(db.loadDraft(1)).toEqual({ text: 'hello' });
  });
});
