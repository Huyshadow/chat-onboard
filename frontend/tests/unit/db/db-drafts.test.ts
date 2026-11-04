import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CryptoError } from '../../../src/db/crypto';
import { openChatDatabase, type ChatDatabase } from '../../../src/db/database';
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

  it('keeps an encrypted draft after reopen without changing the outbox', () => {
    const db = open();
    db.saveState({ convs: [], outbox: [{ convId: 1, clientMsgId: 'c1', body: 'submitted', ts: 1, state: 'pending' }], lastClientId: 1, recentRequests: [] });
    const before = db.load();
    expect(db.saveDraft(1, '  draft-secret-42\n')).toEqual({ saved: true });
    expect(db.load()).toEqual(before);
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

  it('keeps an empty save deleted across reopen and legacy import', () => {
    const db = open();
    db.saveDraft(1, 'new draft');
    db.saveDraft(1, '');
    close(db);
    const again = open();
    expect(again.importDrafts([{ convId: 1, text: 'stale legacy draft' }, { convId: 2, text: 'legacy draft' }])).toEqual({ accepted: [1, 2] });
    expect(again.loadDraft(1)).toEqual({ text: '' });
    expect(again.loadDraft(2)).toEqual({ text: 'legacy draft' });
  });

  it('lets a later nonempty save replace a deletion marker', () => {
    const db = open();
    db.saveDraft(1, '');
    db.saveDraft(1, 'new typing');
    db.importDrafts([{ convId: 1, text: 'older typing' }]);
    expect(db.loadDraft(1)).toEqual({ text: 'new typing' });
  });

  it('acknowledges existing SQLite drafts while keeping them ahead of legacy text', () => {
    const db = open();
    db.saveDraft(1, 'newer');
    expect(db.importDrafts([{ convId: 1, text: 'older' }])).toEqual({ accepted: [1] });
    expect(db.loadDraft(1)).toEqual({ text: 'newer' });
  });

  it('rejects an invalid import batch without retaining its valid rows', () => {
    const db = open();
    expect(() => db.importDrafts([{ convId: 1, text: 'valid' }, { convId: 2, text: 'x'.repeat(MAX_CHAT_BODY + 1) }])).toThrow();
    expect(db.loadDraft(1)).toEqual({ text: '' });
    expect(db.legacyDraftState()).toEqual({ complete: false });
    expect(db.importDrafts([{ convId: 1, text: 'retry' }])).toEqual({ accepted: [1] });
    expect(db.loadDraft(1)).toEqual({ text: 'retry' });
  });

  it('retries duplicate imports idempotently and acknowledges each conversation once', () => {
    const db = open();
    const rows = [{ convId: 1, text: 'original' }, { convId: 1, text: 'duplicate' }];
    expect(db.importDrafts(rows)).toEqual({ accepted: [1] });
    expect(db.importDrafts(rows)).toEqual({ accepted: [1] });
    expect(db.loadDraft(1)).toEqual({ text: 'original' });
  });

  it('commits legacy import completion across reopen and rejects subsequent imports', () => {
    const db = open();
    expect(db.legacyDraftState()).toEqual({ complete: false });
    expect(db.finishLegacyDraftImport()).toEqual({ complete: true });
    close(db);
    const again = open();
    expect(again.legacyDraftState()).toEqual({ complete: true });
    expect(() => again.importDrafts([{ convId: 1, text: 'old' }])).toThrow();
    again.saveDraft(1, 'new');
    expect(again.loadDraft(1)).toEqual({ text: 'new' });
  });

  it('clears drafts and deletion markers durably and prevents future legacy import', () => {
    const db = open();
    db.saveDraft(1, 'draft');
    db.saveDraft(2, '');
    db.clearDrafts();
    close(db);
    const again = open();
    expect(again.loadDraft(1)).toEqual({ text: '' });
    expect(again.legacyDraftState()).toEqual({ complete: true });
    expect(() => again.importDrafts([{ convId: 1, text: 'stale' }])).toThrow();
    const raw = new DatabaseSync(file);
    try {
      expect(raw.prepare('SELECT COUNT(*) AS n FROM draft_tombstones').get()).toEqual({ n: 0 });
    } finally { raw.close(); }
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
});
