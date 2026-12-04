import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { createLogger } from '../../../src/platform/logger';
import type { StoredMessage } from '../../../src/shared/ipc/dal';

const msg = (convId: number, id: number): StoredMessage => ({ convId, serverId: id, serverMsgId: `s${convId}-${id}`, sender: 'bob', body: `body ${id}`, ts: id });
const account = { userId: 'alice', deviceId: 'dev-1' };

describe('client DB v7 sync state (account_store, conv_state, conv_receipts)', () => {
  let dir: string;
  let file: string;
  const key = randomBytes(32);
  const log = createLogger([]);
  const open = () => openChatDatabase({ file, key, log, account });
  /** Reads the raw tables, bypassing the store. */
  const peek = <T>(sql: string): T[] => {
    const raw = new DatabaseSync(file);
    try { return raw.prepare(sql).all() as T[]; } finally { raw.close(); }
  };
  const state = () => ({
    messages: peek<{ conv_id: number; server_id: number }>('SELECT conv_id, server_id FROM messages ORDER BY conv_id, server_id').map((r) => [r.conv_id, r.server_id]),
    synced: peek<{ conv_id: number; synced_id: number }>('SELECT conv_id, synced_id FROM conv_state ORDER BY conv_id').map((r) => [r.conv_id, r.synced_id]),
    pts: peek<{ pts: number }>('SELECT pts FROM account_store').map((r) => r.pts),
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'deskflow-sync-'));
    file = join(dir, 'chat.db');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('a new file starts at pts 0, server offset 0 and no synced ids', () => {
    const db = open();
    try {
      expect(db.loadPts()).toBe(0);
      expect(db.loadServerOffset()).toBe(0);
      expect(db.loadSyncedIds()).toEqual(new Map());
    } finally { db.close(); }
  });

  it('applyUpdates writes msgs, synced_id and pts in one tx', () => {
    const db = open();
    try {
      db.applyUpdates({ messages: [msg(1, 1), msg(1, 2), msg(2, 1)], syncedIds: new Map([[1, 2], [2, 1]]), pts: 7 });
      expect(db.loadPts()).toBe(7);
      expect(db.loadSyncedIds()).toEqual(new Map([[1, 2], [2, 1]]));
      expect(state().messages).toEqual([[1, 1], [1, 2], [2, 1]]);
      expect(peek('SELECT user_id, device_id FROM account_store')).toEqual([{ user_id: 'alice', device_id: 'dev-1' }]);
    } finally { db.close(); }
    const again = open();
    try {
      expect(again.loadPts()).toBe(7);
      expect(again.loadSyncedIds()).toEqual(new Map([[1, 2], [2, 1]]));
    } finally { again.close(); }
  });

  it('applyUpdates: a throw inside the tx leaves messages, synced_id and pts as they were', () => {
    const db = open();
    try {
      db.applyUpdates({ messages: [msg(1, 1)], syncedIds: new Map([[1, 1]]), pts: 3 });
      const before = state();
      // The last message cannot be sealed, so the throw comes after every other write of the page.
      const poisoned = { ...msg(1, 3), body: Symbol('not a string') } as unknown as StoredMessage;
      expect(() => db.applyUpdates({ messages: [msg(1, 2), poisoned], syncedIds: new Map([[1, 2], [2, 9]]), pts: 9 })).toThrow();
      expect(state()).toEqual(before);
      expect(before).toEqual({ messages: [[1, 1]], synced: [[1, 1]], pts: [3] });
      expect(db.loadPts()).toBe(3);
      expect(db.loadSyncedIds()).toEqual(new Map([[1, 1]]));
      // The database is still usable and the same page applies once the bad row is gone.
      db.applyUpdates({ messages: [msg(1, 2)], syncedIds: new Map([[1, 2]]), pts: 9 });
      expect(state()).toEqual({ messages: [[1, 1], [1, 2]], synced: [[1, 2]], pts: [9] });
    } finally { db.close(); }
  });

  it('applyReactLog: a row that throws leaves the earlier rows of the page, the stored counts and the cursor unwritten', () => {
    const db = open();
    try {
      const row = (seq: number, m: number, user: string, amount: unknown = 1) => ({ seq, msg: m, user, key: 'heart', op: 'add' as const, amount: amount as number, at: '2026-12-03T10:00:00Z' });
      db.applyUpdates({ messages: [msg(1, 1), msg(1, 2)], syncedIds: new Map([[1, 2]]), pts: 3 });
      db.reactions.applyReactLog(1, [row(1, 1, 'alice')], 1);
      // The first row is valid; the second cannot be stored. Rows are checked before anything is written.
      expect(() => db.reactions.applyReactLog(1, [row(2, 1, 'alice'), row(3, 2, 'bob', Symbol('x'))], 3)).toThrow();
      // The message is alice's and the account is alice's: another member's row would be named, hers is mine.
      expect(db.reactions.messageReacts(1, 1)).toMatchObject({ rows: [{ userId: '', reactKey: 'heart', count: 1 }, { userId: 'alice', reactKey: 'heart', count: 1 }], reactionRev: 1 });
      expect(db.reactions.messageReacts(1, 2)).toMatchObject({ rows: [], reactionRev: 0 });
      expect(db.reactions.reactLastSeq(1)).toBe(1);
      expect(db.loadPts()).toBe(3);
    } finally { db.close(); }
  });

  it('pts and synced_id never go backwards, and a message that is already stored is kept as it was', () => {
    const db = open();
    try {
      db.applyUpdates({ messages: [msg(1, 1)], syncedIds: new Map([[1, 5]]), pts: 10 });
      db.applyUpdates({ messages: [{ ...msg(1, 1), body: 'second copy' }], syncedIds: new Map([[1, 2]]), pts: 4 });
      expect(db.loadPts()).toBe(10);
      expect(db.loadSyncedIds()).toEqual(new Map([[1, 5]]));
      expect(db.appendPage({ convId: 1, messages: [msg(1, 1)], meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 } })).toBe(0);
    } finally { db.close(); }
  });

  it('applyUpdates keeps the pre-v1 cursor columns of a conversation it touches', () => {
    const db = open();
    try {
      db.appendPage({ convId: 1, messages: [msg(1, 1)], meta: { convId: 1, cursor: 1, lastSeq: 4, readSeq: 2 } });
      db.applyUpdates({ messages: [], syncedIds: new Map([[1, 4]]), pts: 1 });
      expect(db.load().convs).toEqual([{ convId: 1, cursor: 1, lastSeq: 4, readSeq: 2 }]);
      expect(db.loadSyncedIds()).toEqual(new Map([[1, 4]]));
    } finally { db.close(); }
  });

  it('saves the server clock offset next to pts', () => {
    const db = open();
    try {
      db.saveServerOffset(-1250);
      expect(db.loadServerOffset()).toBe(-1250);
      db.applyUpdates({ messages: [], syncedIds: new Map(), pts: 5 });
      expect(db.loadServerOffset()).toBe(-1250);
      expect(db.loadPts()).toBe(5);
      db.saveServerOffset(40);
      expect(db.loadPts()).toBe(5);
    } finally { db.close(); }
    const again = open();
    try { expect(again.loadServerOffset()).toBe(40); } finally { again.close(); }
  });

  it('receipts only go up, and a null read_at never replaces a real one', () => {
    const db = open();
    try {
      db.saveReceipts([{ convId: 1, userId: 'bob', deliveredId: 5, readId: 3, readAt: 100 }, { convId: 1, userId: 'alice', deliveredId: 0, readId: 4, readAt: null }]);
      db.saveReceipts([{ convId: 1, userId: 'bob', deliveredId: 4, readId: 3, readAt: null }]);
      expect(db.loadReceipts()).toEqual([
        { convId: 1, userId: 'alice', deliveredId: 4, readId: 4, readAt: null },
        { convId: 1, userId: 'bob', deliveredId: 5, readId: 3, readAt: 100 },
      ]);
      db.saveReceipts([{ convId: 1, userId: 'bob', deliveredId: 6, readId: 5, readAt: 200 }]);
      expect(db.loadReceipts()[1]).toEqual({ convId: 1, userId: 'bob', deliveredId: 6, readId: 5, readAt: 200 });
    } finally { db.close(); }
  });

  it('clearCacheKeepUnsent deletes the sent rows, conv_state and conv_receipts, and keeps the unsent rows, drafts and the account row (F9)', () => {
    const db = open();
    try {
      db.appendPage({ convId: 1, messages: [msg(1, 1)], meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 } });
      db.applyUpdates({ messages: [msg(1, 2), msg(2, 1)], syncedIds: new Map([[1, 2], [2, 1]]), pts: 12 });
      db.saveReceipts([{ convId: 1, userId: 'bob', deliveredId: 2, readId: 1, readAt: 5 }]);
      db.saveServerOffset(77);
      db.saveDraft(1, 'keep me');
      db.writeBatch([{ op: 'saveUnsent', row: { clientMsgId: '101', convId: 1, body: 'unsent', ts: 1, status: 'pending', attempts: 0 } }]);
      db.clearCacheKeepUnsent();
      expect(peek("SELECT COUNT(*) AS n FROM messages WHERE status = 'sent'")).toEqual([{ n: 0 }]);
      expect(peek('SELECT COUNT(*) AS n FROM conv_state')).toEqual([{ n: 0 }]);
      expect(peek('SELECT COUNT(*) AS n FROM conv_receipts')).toEqual([{ n: 0 }]);
      expect(db.loadSyncedIds()).toEqual(new Map());
      expect(db.loadUnsent()).toEqual([{ clientMsgId: '101', convId: 1, body: 'unsent', ts: 1, status: 'pending', attempts: 0 }]);
      expect(db.maxClientMsgId()).toBe('101');
      expect(db.loadDraft(1)).toEqual({ text: 'keep me' });
      expect(peek('SELECT user_id, device_id FROM account_store')).toEqual([{ user_id: 'alice', device_id: 'dev-1' }]);
      expect(db.loadServerOffset()).toBe(77);
      // Unsent messages still list after the reload; sent history is gone.
      expect(db.messages('alice', { convId: 1, limit: 10 }).messages.map((m) => [m.seq, m.body])).toEqual([[null, 'unsent']]);
    } finally { db.close(); }
  });

  it('a clear is one tx: when it fails nothing is deleted', () => {
    const db = open();
    try {
      db.applyUpdates({ messages: [msg(1, 1)], syncedIds: new Map([[1, 1]]), pts: 2 });
    } finally { db.close(); }
    const raw = new DatabaseSync(file);
    // conv_receipts cannot be deleted from, so the clear fails after messages and conv_state were emptied.
    raw.exec("CREATE TRIGGER no_clear BEFORE DELETE ON conv_receipts BEGIN SELECT RAISE(ABORT, 'no'); END");
    raw.exec('INSERT INTO conv_receipts (conv_id, user_id) VALUES (1, \'bob\')');
    raw.close();
    const again = open();
    try {
      expect(() => again.clearCacheKeepUnsent()).toThrow();
      expect(state().messages).toEqual([[1, 1]]);
      expect(state().synced).toEqual([[1, 1]]);
    } finally { again.close(); }
  });
});
