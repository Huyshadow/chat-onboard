import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openChatDatabase, type ChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { createLogger } from '../../../src/platform/logger';
import { MAX_UNSENT_LISTED, PREVIEW_CHARS } from '../../../src/shared/limits';
import { chatConversations, chatMessages } from '../../../src/shared/ipc/channels/chat';
import type { StoredMessage, UnsentRow } from '../../../src/shared/ipc/dal';

function msg(convId: number, seq: number, extra: Partial<StoredMessage> = {}): StoredMessage {
  return { convId, serverId: seq, serverMsgId: `s${seq}`, sender: 'bob', body: `body ${seq}`, ts: seq, ...extra };
}

describe('chat database queries', () => {
  let dir: string;
  let file: string;
  let db: ChatDatabase;
  const key = randomBytes(32);
  let lines: string[] = [];
  const log = createLogger([(line) => lines.push(line)]);
  const warns = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l['event'] === 'db.row_unreadable');

  const seed = (
    convId: number,
    seqs: number[],
    meta: { cursor: number; lastSeq: number; readSeq: number },
    make: (seq: number) => StoredMessage = (seq) => msg(convId, seq),
  ) => db.appendPage({ convId, messages: seqs.map(make), meta: { convId, ...meta } });

  beforeEach(() => {
    lines = [];
    dir = mkdtempSync(join(tmpdir(), 'deskflow-dbq-'));
    file = join(dir, 'chat.db');
    db = openChatDatabase({ file, key, log });
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('lists conversations newest first with an 80-char preview and unread from the state', () => {
    // G6: unread is the count of stored messages from others above my read id (2, 3 and 4), not last_seq - read_seq.
    seed(1, [1, 2, 3, 4], { cursor: 4, lastSeq: 4, readSeq: 1 }, (s) => msg(1, s, { ts: 10, body: 'x'.repeat(200) }));
    seed(
      2,
      [1],
      { cursor: 1, lastSeq: 1, readSeq: 5 },
      (s) => msg(2, s, { ts: 20, body: '', attachment: { mediaId: randomUUID(), name: 'pic.png', size: 3, mime: 'image/png', sha256: 'a'.repeat(64) } }),
    );
    seed(3, [1], { cursor: 1, lastSeq: 1, readSeq: 0 }, (s) => msg(3, s, { ts: 10 }));
    const { items } = db.conversations();
    expect(items.map((i) => i.convId)).toEqual([2, 1, 3]);
    expect(items[0]).toMatchObject({ preview: 'pic.png', lastTs: 20, unread: 0 });
    expect(items[1]).toMatchObject({ preview: 'x'.repeat(PREVIEW_CHARS), lastTs: 10, unread: 3, lastSeq: 4, readSeq: 1 });
  });

  it('lists the newest reaction by someone else on my messages: who, which react and when (v12)', () => {
    db.close();
    db = openChatDatabase({ file, key, log, account: { userId: 'me', deviceId: 'pc' } });
    seed(1, [1, 2, 3], { cursor: 3, lastSeq: 3, readSeq: 0 }, (s) => msg(1, s, { sender: s === 3 ? 'bob' : 'me', ts: s }));
    seed(2, [1], { cursor: 1, lastSeq: 1, readSeq: 0 }, (s) => msg(2, s, { sender: 'me', ts: 10 }));
    const add = (seq: number, m: number, user: string, key: string, at: string) => ({ seq, msg: m, user, key, op: 'add' as const, amount: 1, at });
    db.reactions.applyReactLog(1, [
      add(1, 1, 'alice', 'heart', '2026-12-02T10:00:00Z'),
      // My own reaction is never "someone else's"; the newest of the others is carol's.
      add(2, 2, 'me', 'wow', '2026-12-02T12:00:00Z'),
      add(3, 2, 'carol', 'wow', '2026-12-02T11:00:00Z'),
      // Somebody else's message: its reactions say nothing about mine.
      add(4, 3, 'dave', 'like', '2026-12-02T13:00:00Z'),
    ], 4);
    const { items } = db.conversations();
    expect(items.find((i) => i.convId === 1)?.lastReact).toEqual({ at: Date.parse('2026-12-02T11:00:00Z'), by: 'carol', emoji: 'wow' });
    expect(items.find((i) => i.convId === 2)?.lastReact).toBeUndefined();
    expect(chatConversations.response.safeParse({ items }).success).toBe(true);
  });

  describe('lastReact (the conv_last_react pointer)', () => {
    const at = (iso: string) => Date.parse(iso);
    const add = (seq: number, m: number, user: string, key: string, time: string) => ({ seq, msg: m, user, key, op: 'add' as const, amount: 1, at: time });
    const clear = (seq: number, m: number, user: string, key: string) => ({ seq, msg: m, user, key, op: 'clear' as const, amount: 1, at: '2026-12-02T20:00:00Z' });
    const last = (convId = 1) => db.conversations().items.find((i) => i.convId === convId)?.lastReact;
    beforeEach(() => {
      db.close();
      db = openChatDatabase({ file, key, log, account: { userId: 'me', deviceId: 'pc' } });
    });

    it('clearing the newest reaction falls back to the next newest, then to none', () => {
      seed(1, [1, 2, 3], { cursor: 3, lastSeq: 3, readSeq: 0 }, (s) => msg(1, s, { sender: 'me', ts: s }));
      db.reactions.applyReactLog(1, [add(1, 1, 'alice', 'heart', '2026-12-02T10:00:00Z'), add(2, 2, 'carol', 'wow', '2026-12-02T11:00:00Z'), add(3, 3, 'dave', 'like', '2026-12-02T12:00:00Z')], 3);
      expect(last()).toEqual({ at: at('2026-12-02T12:00:00Z'), by: 'dave', emoji: 'like' });
      db.reactions.applyReactLog(1, [clear(4, 3, 'dave', 'like')], 4);
      expect(last()).toEqual({ at: at('2026-12-02T11:00:00Z'), by: 'carol', emoji: 'wow' });
      db.reactions.applyReactLog(1, [clear(5, 2, 'carol', 'wow')], 5);
      expect(last()).toEqual({ at: at('2026-12-02T10:00:00Z'), by: 'alice', emoji: 'heart' });
      db.reactions.applyReactLog(1, [clear(6, 1, 'alice', 'heart')], 6);
      expect(last()).toBeUndefined();
    });

    it('a newer reaction on another message takes over; an older one leaves it', () => {
      seed(1, [1, 2], { cursor: 2, lastSeq: 2, readSeq: 0 }, (s) => msg(1, s, { sender: 'me', ts: s }));
      db.reactions.applyReactLog(1, [add(1, 1, 'alice', 'heart', '2026-12-02T10:00:00Z')], 1);
      db.reactions.applyReactLog(1, [add(2, 2, 'carol', 'wow', '2026-12-02T09:00:00Z')], 2);
      expect(last()).toEqual({ at: at('2026-12-02T10:00:00Z'), by: 'alice', emoji: 'heart' });
      db.reactions.applyReactLog(1, [add(3, 2, 'carol', 'wow', '2026-12-02T11:00:00Z')], 3);
      expect(last()).toEqual({ at: at('2026-12-02T11:00:00Z'), by: 'carol', emoji: 'wow' });
    });

    it('recalling the message it points at falls back to the next newest', () => {
      seed(1, [1, 2], { cursor: 2, lastSeq: 2, readSeq: 0 }, (s) => msg(1, s, { sender: 'me', ts: s }));
      db.reactions.applyReactLog(1, [add(1, 1, 'alice', 'heart', '2026-12-02T10:00:00Z'), add(2, 2, 'carol', 'wow', '2026-12-02T11:00:00Z')], 2);
      expect(last()?.by).toBe('carol');
      db.applyUpdates({ pts: 1, syncedIds: new Map(), messages: [], recalls: [{ convId: 1, serverId: 2 }] });
      expect(last()).toEqual({ at: at('2026-12-02T10:00:00Z'), by: 'alice', emoji: 'heart' });
      db.applyUpdates({ pts: 2, syncedIds: new Map(), messages: [], recalls: [{ convId: 1, serverId: 1 }] });
      expect(last()).toBeUndefined();
    });

    it('a message stored later that turns out to be mine shows up; one that is not mine never does', () => {
      seed(1, [1], { cursor: 1, lastSeq: 1, readSeq: 0 }, (s) => msg(1, s, { sender: 'me', ts: s }));
      // 2 and 3 are not stored yet: their reactions are folded but never touch the chat list.
      db.reactions.applyReactLog(1, [add(1, 2, 'alice', 'heart', '2026-12-02T10:00:00Z'), add(2, 3, 'dave', 'like', '2026-12-02T12:00:00Z')], 2);
      expect(last()).toBeUndefined();
      seed(1, [2], { cursor: 2, lastSeq: 2, readSeq: 0 }, (s) => msg(1, s, { sender: 'me', ts: s }));
      expect(last()).toEqual({ at: at('2026-12-02T10:00:00Z'), by: 'alice', emoji: 'heart' });
      seed(1, [3], { cursor: 3, lastSeq: 3, readSeq: 0 }, (s) => msg(1, s, { sender: 'bob', ts: s }));
      expect(last()).toEqual({ at: at('2026-12-02T10:00:00Z'), by: 'alice', emoji: 'heart' });
      // Its counts and who rows stay.
      expect(db.reactions.messageReacts(1, 3)?.rows).toEqual([{ userId: '', reactKey: 'like', count: 1 }, { userId: 'dave', reactKey: 'like', count: 1 }]);
    });

    it('a message of someone else never sets it, and recalled rows are not counted', () => {
      seed(1, [1, 2], { cursor: 2, lastSeq: 2, readSeq: 0 }, (s) => msg(1, s, { sender: s === 1 ? 'bob' : 'me', ts: s }));
      db.reactions.applyReactLog(1, [add(1, 1, 'dave', 'like', '2026-12-02T13:00:00Z')], 1);
      expect(last()).toBeUndefined();
      db.reactions.applyReactLog(1, [add(2, 2, 'carol', 'wow', '2026-12-02T11:00:00Z')], 2);
      expect(last()?.by).toBe('carol');
      db.applyUpdates({ pts: 1, syncedIds: new Map(), messages: [], recalls: [{ convId: 1, serverId: 2 }] });
      expect(last()).toBeUndefined();
    });

    it('a too_far head drops the chat\'s pointer with its messages', () => {
      seed(1, [1], { cursor: 1, lastSeq: 1, readSeq: 0 }, (s) => msg(1, s, { sender: 'me', ts: s }));
      db.reactions.applyReactLog(1, [add(1, 1, 'alice', 'heart', '2026-12-02T10:00:00Z')], 1);
      expect(last()).toBeDefined();
      db.applyUpdates({ pts: 5, syncedIds: new Map(), messages: [], snapshot: true, heads: [{ convId: 1, lastServerId: 9, readId: 0 }] });
      expect(last()).toBeUndefined();
    });
  });

  it('lists a stored attachment as its id, name, size and kind, never its hash', () => {
    const mediaId = randomUUID();
    seed(1, [1, 2], { cursor: 2, lastSeq: 2, readSeq: 0 }, (s) =>
      s === 2 ? msg(1, s, { attachment: { mediaId, name: 'clip.mp4', size: 9, mime: 'video/mp4', sha256: 'b'.repeat(64) } }) : msg(1, s),
    );
    const { messages } = db.messages('me', { convId: 1, limit: 10 });
    expect(messages[0]?.attachment).toBeNull();
    expect(messages[1]?.attachment).toEqual({ mediaId, name: 'clip.mp4', size: 9, kind: 'video' });
  });

  it('pages below the cursor, oldest first, hasMore while rows remain, and never above the cursor', () => {
    seed(1, [1, 2, 3, 4, 5], { cursor: 3, lastSeq: 5, readSeq: 0 });
    const first = db.messages('me', { convId: 1, limit: 10 });
    expect(first.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(first.hasMore).toBe(false);
    const small = db.messages('me', { convId: 1, limit: 2 });
    expect(small.messages.map((m) => m.seq)).toEqual([2, 3]);
    expect(small.hasMore).toBe(true);
    const older = db.messages('me', { convId: 1, beforeSeq: 2, limit: 2 });
    expect(older.messages.map((m) => m.seq)).toEqual([1]);
    expect(older.hasMore).toBe(false);
    expect(db.messages('me', { convId: 9, limit: 2 })).toEqual({ messages: [], hasMore: false });
  });

  it('the first page carries the newest 100 unsent entries after the history, marked by their state', () => {
    seed(1, [1], { cursor: 1, lastSeq: 1, readSeq: 0 });
    const lastIndex = MAX_UNSENT_LISTED + 4;
    const rows: UnsentRow[] = Array.from({ length: MAX_UNSENT_LISTED + 5 }, (_, i) => ({
      clientMsgId: String(1000 + i),
      convId: 1,
      body: `unsent ${i}`,
      ts: 100 + i,
      status: i === lastIndex ? 'uploading' : 'pending',
      attempts: 0,
      ...(i === lastIndex ? { attachment: { path: '/secret/file.png', name: 'f.png', size: 2, mime: 'image/png' } } : {}),
    }));
    db.writeBatch(rows.map((row) => ({ op: 'saveUnsent', row })));
    const page = db.messages('me', { convId: 1, limit: 10 });
    expect(page.messages).toHaveLength(1 + MAX_UNSENT_LISTED);
    const unsent = page.messages.slice(1);
    expect(unsent[0]).toMatchObject({ seq: null, clientMsgId: '1005', mine: true, state: 'pending', sender: 'me' });
    expect(unsent[unsent.length - 1]).toMatchObject({ state: 'uploading', attachment: { mediaId: null, name: 'f.png', size: 2, kind: 'image' } });
    expect(JSON.stringify(page)).not.toContain('/secret');
    expect(db.messages('me', { convId: 1, beforeSeq: 5, limit: 10 }).messages.every((m) => m.seq !== null)).toBe(true);
  });

  it('G11: sent rows by server_id, then unsent rows by client_msg_id (NULLS LAST)', () => {
    seed(1, [1, 2], { cursor: 2, lastSeq: 2, readSeq: 0 });
    // Saved out of id order (a retried row kept its old place): the list still orders unsent rows by client_msg_id.
    // One of them with a later ts than the others: order is the id, never the time. '99' is a shorter, older id.
    const rows: UnsentRow[] = ['1700000000300', '1700000000100', '99', '1700000000200'].map((id) => ({ clientMsgId: id, convId: 1, body: id, ts: id === '1700000000100' ? 9e12 : 1, status: 'pending', attempts: 0 }));
    db.writeBatch(rows.map((row) => ({ op: 'saveUnsent', row })));
    const page = db.messages('me', { convId: 1, limit: 10 });
    expect(page.messages.map((m) => m.seq ?? m.clientMsgId)).toEqual([1, 2, '99', '1700000000100', '1700000000200', '1700000000300']);
    // Sent later: it moves up among the sent rows by its server_id (an attachment sent after the texts gets a later one, G4).
    db.applyUpdates({ messages: [msg(1, 3, { sender: '', senderDeviceId: '', clientMsgId: '1700000000100', body: '1700000000100' })], syncedIds: new Map([[1, 3]]), pts: 3 });
    expect(db.messages('me', { convId: 1, limit: 10 }).messages.map((m) => m.seq ?? m.clientMsgId)).toEqual([1, 2, 3, '99', '1700000000200', '1700000000300']);
  });

  it('a stored page says more is older on the server until history reaches the start (G7)', () => {
    db.applyUpdates({ messages: [msg(1, 40), msg(1, 41)], syncedIds: new Map([[1, 41]]), pts: 2 });
    expect(db.messages('me', { convId: 1, limit: 50 }).hasMore).toBe(true);
    db.saveHistory(1, [msg(1, 39)], 0);
    expect(db.messages('me', { convId: 1, limit: 50 })).toMatchObject({ hasMore: false });
  });

  it('skips a tampered row and logs db.row_unreadable once', () => {
    seed(1, [1, 2, 3], { cursor: 9, lastSeq: 9, readSeq: 0 });
    const raw = new DatabaseSync(file);
    raw.exec('UPDATE messages SET server_id = 9 WHERE server_id = 2');
    raw.close();
    const page = db.messages('me', { convId: 1, limit: 10 });
    expect(page.messages.map((m) => m.seq)).toEqual([1, 3]);
    expect(warns()).toHaveLength(1);
    expect(warns()[0]).toMatchObject({ convId: 1, seq: 9, skipped: 1 });
  });

  it('listMessages logs db.row_unreadable once when the stored cursor fails its schema', () => {
    seed(1, [1, 2], { cursor: 2, lastSeq: 2, readSeq: 0 });
    const raw = new DatabaseSync(file);
    raw.exec('UPDATE conv_state SET cursor = -5 WHERE conv_id = 1');
    raw.close();
    expect(db.messages('me', { convId: 1, limit: 10 }).messages).toEqual([]);
    expect(warns()).toEqual([expect.objectContaining({ table: 'conv_state', convId: 1, skipped: 1 })]);
  });

  it('pages and the list answer with a tampered ts, sender, client id, state or cursor skipped, and still pass the channel schemas', () => {
    seed(1, [1, 2, 3, 4], { cursor: 4, lastSeq: 4, readSeq: 0 });
    seed(2, [1], { cursor: 1, lastSeq: 1, readSeq: 0 });
    seed(3, [1], { cursor: 1, lastSeq: 1, readSeq: 0 });
    db.writeBatch([
      { op: 'saveUnsent', row: { clientMsgId: '11', convId: 1, body: 'x', ts: 1, status: 'pending', attempts: 0 } },
      { op: 'saveUnsent', row: { clientMsgId: '12', convId: 1, body: 'y', ts: 2, status: 'pending', attempts: 0 } },
    ]);
    const raw = new DatabaseSync(file);
    raw.exec("UPDATE messages SET ts = 'x' WHERE conv_id = 1 AND server_id = 1");
    raw.exec(`UPDATE messages SET sender = '${'s'.repeat(70)}' WHERE conv_id = 1 AND server_id = 2`);
    raw.exec(`UPDATE messages SET client_msg_id = '${'c'.repeat(300)}' WHERE conv_id = 1 AND server_id = 3`);
    raw.exec("UPDATE messages SET ts = 'x' WHERE client_msg_id = '11'");
    raw.exec("UPDATE messages SET ts = 'x' WHERE conv_id = 2");
    raw.exec('UPDATE conv_state SET cursor = -1 WHERE conv_id = 3');
    raw.close();
    const page = db.messages('me', { convId: 1, limit: 10 });
    expect(chatMessages.response.safeParse(page).success).toBe(true);
    expect(page.messages.map((m) => m.seq)).toEqual([4, null]);
    expect(warns()).toHaveLength(1);
    lines = [];
    const list = db.conversations();
    expect(chatConversations.response.safeParse(list).success).toBe(true);
    expect(list.items.map((i) => i.convId).sort()).toEqual([1, 2, 3]);
    expect(list.items.find((i) => i.convId === 2)?.preview).toBeNull();
    expect(db.messages('me', { convId: 3, limit: 10 }).messages).toEqual([]);
  });

  it('mine is true for the signed-in user only', () => {
    seed(1, [1, 2], { cursor: 2, lastSeq: 2, readSeq: 0 }, (s) => msg(1, s, { sender: s === 1 ? 'me' : 'bob' }));
    expect(db.messages('me', { convId: 1, limit: 10 }).messages.map((m) => m.mine)).toEqual([true, false]);
  });

  it('a page carries the counts the log gave per message and the seq of the last row applied to each, without other conversations', () => {
    seed(1, [1, 2, 3], { cursor: 3, lastSeq: 3, readSeq: 0 });
    seed(2, [1], { cursor: 1, lastSeq: 1, readSeq: 0 });
    const row = (seq: number, c: number, m: number, user: string, key: string, op: 'add' | 'clear' = 'add', amount = 1) => ({ seq, msg: m, user, key, op, amount, at: '2026-12-03T10:00:00Z' });
    db.reactions.applyReactLog(1, [
      row(1, 1, 1, 'bob', 'heart'), row(2, 1, 1, 'bob', 'heart'), row(3, 1, 1, 'bob', 'heart'), row(4, 1, 1, 'me', 'like'),
      // Set, then cleared: no rows but the seq is kept.
      row(5, 1, 3, 'bob', 'wow'), row(6, 1, 3, 'bob', 'wow', 'clear', 1),
    ], 6);
    db.reactions.applyReactLog(2, [row(7, 2, 1, 'bob', 'wow')], 7);
    const page = db.messages('me', { convId: 1, limit: 10 });
    expect(page.messages.map((m) => [m.reacts, m.reactionRev])).toEqual([
      [{ rows: [{ userId: 'bob', reactKey: 'heart', count: 3 }, { userId: 'me', reactKey: 'like', count: 1 }], pending: false, failed: false }, 4],
      [undefined, undefined],
      [undefined, 6],
    ]);
    expect(chatMessages.response.safeParse(page).success).toBe(true);
  });
});
