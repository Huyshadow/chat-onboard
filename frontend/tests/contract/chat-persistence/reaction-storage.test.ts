// The device's reaction cache (react log, v13): each message's counts as the sum of its react log rows, the chat's cursor
// (react_last_seq), member names, the chat list and the react catalogue. The same cases run against SQLite, IndexedDB and the
// desktop DAL. The reaction rows are written by applyReactLog only: a message row carries none.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { RunnerTestSuite } from 'vitest';
import { recordCheck } from '../../helpers/reaction/report';
import type { ReactionCache } from '../../../src/chat/application/reactions/reaction-cache';
import { createBlobSourceRegistry } from '../../../src/chat/adapters/storage/blob-source-registry';
import { openChatPersistence } from '../../../src/chat/adapters/storage/dal-store';
import { openIndexedDbStore, type IndexedDbStore } from '../../../src/chat/adapters/storage/indexeddb-store';
import { openChatDatabase, type ChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { createLogger } from '../../../src/platform/logger';
import type { ConversationRecord, LogRow, ReactRecord, ReactUploadRecord, StoredMessage } from '../../../src/shared/domain/chat-domain';
import { openDalLink, type DalLink } from '../../helpers/dal-link';
import { batch, msg } from './cases';

interface Harness {
  store: ReactionCache;
  /** Stores messages and the conv's cursor through the existing append path. */
  append(convId: number, messages: StoredMessage[], cursor: number): Promise<void>;
  /** One history page (G7) through saveHistory: what a store does with a message it did not have. */
  history(convId: number, messages: StoredMessage[], historyFrom: number): Promise<void>;
  reopen(): Promise<void>;
  dispose(): Promise<void>;
}

const log = createLogger([]);

function sqlite(): Harness & { file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'chat-reactions-'));
  const file = join(dir, 'chat.db');
  const key = randomBytes(32);
  let db: ChatDatabase = openChatDatabase({ file, key, log, account: { userId: 'bob', deviceId: 'd1' } });
  const store: ReactionCache = {
    messageReacts: async (c, s) => db.reactions.messageReacts(c, s),
    upsertMembers: async (c, rows) => db.reactions.upsertMembers(c, rows),
    members: async (c) => db.reactions.members(c),
    upsertConversations: async (rows) => db.reactions.upsertConversations(rows),
    conversations: async () => db.reactions.conversations(),
    upsertReacts: async (rows, rev) => db.reactions.upsertReacts(rows, rev),
    reacts: async () => db.reactions.reacts(),
    myReacts: async (owner) => db.reactions.myReacts(owner),
    reactsRev: async () => db.reactions.reactsRev(),
    setReactPart: async (k, rev, part, path) => db.reactions.setReactPart(k, rev, part, path),
    reactUploads: async () => db.reactions.reactUploads(),
    saveReactUpload: async (r) => db.reactions.saveReactUpload(r),
    deleteReactUpload: async (id) => db.reactions.deleteReactUpload(id),
    finishReactUpload: async (id, react) => db.reactions.finishReactUpload(id, react),
    markReactionPlayed: async (c, s, rev) => db.reactions.markReactionPlayed(c, s, rev),
    applyReactLog: async (c, rows, last, opts) => db.reactions.applyReactLog(c, rows, last, opts),
    reactLastSeq: async (c) => db.reactions.reactLastSeq(c),
    markReactResync: async (c, start) => db.reactions.markReactResync(c, start),
    reactStates: async (c, ids) => db.reactions.reactStates(c, ids),
    markReactStale: async (c, items) => db.reactions.markReactStale(c, items),
    staleReacts: async (c) => db.reactions.staleReacts(c),
    dueReactChats: async (now, limit) => db.reactions.dueReactChats(now, limit),
    knownRevs: async (c, ids) => db.reactions.knownRevs(c, ids),
  };
  return {
    file,
    store,
    async append(convId, messages, cursor) {
      db.appendPage({ convId, messages, meta: { convId, cursor, lastSeq: Math.max(cursor, ...messages.map((m) => m.serverId)), readSeq: 0 } });
    },
    async history(convId, messages, historyFrom) {
      db.saveHistory(convId, messages, historyFrom);
    },
    async reopen() {
      db.close();
      db = openChatDatabase({ file, key, log, account: { userId: 'bob', deviceId: 'd1' } });
    },
    async dispose() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function indexeddb(): Promise<Harness> {
  const idb = new IDBFactory();
  const open = () => openIndexedDbStore({ idb, keyRange: IDBKeyRange, dbName: 'chat-reactions', sources: createBlobSourceRegistry(), log, account: { userId: 'bob', deviceId: 'd1' } });
  let current: IndexedDbStore = await open();
  const store: ReactionCache = {
    messageReacts: (c, s) => current.messageReacts(c, s),
    upsertMembers: (c, rows) => current.upsertMembers(c, rows),
    members: (c) => current.members(c),
    upsertConversations: (rows) => current.upsertConversations(rows),
    conversations: () => current.conversations(),
    upsertReacts: (rows, rev) => current.upsertReacts(rows, rev),
    reacts: () => current.reacts(),
    myReacts: (owner) => current.myReacts(owner),
    reactsRev: () => current.reactsRev(),
    setReactPart: (k, rev, part, path) => current.setReactPart(k, rev, part, path),
    reactUploads: () => current.reactUploads(),
    saveReactUpload: (r) => current.saveReactUpload(r),
    deleteReactUpload: (id) => current.deleteReactUpload(id),
    finishReactUpload: (id, react) => current.finishReactUpload(id, react),
    markReactionPlayed: (c, s, rev) => current.markReactionPlayed(c, s, rev),
    applyReactLog: (c, rows, last, opts) => current.applyReactLog(c, rows, last, opts),
    reactLastSeq: (c) => current.reactLastSeq(c),
    markReactResync: (c, start) => current.markReactResync(c, start),
    reactStates: (c, ids) => current.reactStates(c, ids),
    markReactStale: (c, items) => current.markReactStale(c, items),
    staleReacts: (c) => current.staleReacts(c),
    dueReactChats: (now, limit) => current.dueReactChats(now, limit),
    knownRevs: (c, ids) => current.knownRevs(c, ids),
  };
  return {
    store,
    async append(convId, messages, cursor) {
      expect((await current.append(batch(convId, messages, cursor))).ok).toBe(true);
    },
    async history(convId, messages, historyFrom) {
      await current.saveHistory(convId, messages, historyFrom);
    },
    async reopen() {
      current.close();
      current = await open();
    },
    async dispose() {
      current.close();
    },
  };
}

/** The desktop path: the chat process's DAL client over a port to the DB runtime and its SQLite file. */
async function dal(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'chat-reactions-dal-'));
  const key = randomBytes(32);
  let link: DalLink = openDalLink(dir, key);
  let current = await openChatPersistence(link.client, log);
  const reaction = (): ReactionCache => {
    expect(isReactionCache(current)).toBe(true);
    return current as unknown as ReactionCache;
  };
  const store: ReactionCache = {
    messageReacts: (c, s) => reaction().messageReacts(c, s),
    upsertMembers: (c, rows) => reaction().upsertMembers(c, rows),
    members: (c) => reaction().members(c),
    upsertConversations: (rows) => reaction().upsertConversations(rows),
    conversations: () => reaction().conversations(),
    upsertReacts: (rows, rev) => reaction().upsertReacts(rows, rev),
    reacts: () => reaction().reacts(),
    myReacts: (owner) => reaction().myReacts(owner),
    reactsRev: () => reaction().reactsRev(),
    setReactPart: (k, rev, part, path) => reaction().setReactPart(k, rev, part, path),
    reactUploads: () => reaction().reactUploads(),
    saveReactUpload: (r) => reaction().saveReactUpload(r),
    deleteReactUpload: (id) => reaction().deleteReactUpload(id),
    finishReactUpload: (id, react) => reaction().finishReactUpload(id, react),
    markReactionPlayed: (c, s, rev) => reaction().markReactionPlayed(c, s, rev),
    applyReactLog: (c, rows, last, opts) => reaction().applyReactLog(c, rows, last, opts),
    reactLastSeq: (c) => reaction().reactLastSeq(c),
    markReactResync: (c, start) => reaction().markReactResync(c, start),
    reactStates: (c, ids) => reaction().reactStates(c, ids),
    markReactStale: (c, items) => reaction().markReactStale(c, items),
    staleReacts: (c) => reaction().staleReacts(c),
    dueReactChats: (now, limit) => reaction().dueReactChats(now, limit),
    knownRevs: (c, ids) => reaction().knownRevs(c, ids),
  };
  return {
    store,
    async append(convId, messages, cursor) {
      expect((await current.append(batch(convId, messages, cursor))).ok).toBe(true);
    },
    async history(convId, messages, historyFrom) {
      await current.saveHistory(convId, messages, historyFrom);
    },
    async reopen() {
      await current.flush();
      link.shutdown();
      link = openDalLink(dir, key);
      current = await openChatPersistence(link.client, log);
    },
    async dispose() {
      link.close();
    },
  };
}

function isReactionCache(x: object): boolean {
  return 'messageReacts' in x && 'conversations' in x && 'reacts' in x && 'markReactionPlayed' in x;
}

const conv = (convId: number, over: Partial<ConversationRecord> = {}): ConversationRecord => ({
  convId,
  kind: 'group',
  title: `Group ${convId}`,
  peerUser: null,
  peerName: null,
  memberCount: 3,
  updatedAt: 1_700_000_000_000 + convId,
  ...over,
});

const react = (reactId: string, over: Partial<ReactRecord> = {}): ReactRecord => ({
  reactKey: `key-${reactId}`,
  reactId,
  name: `Name ${reactId}`,
  ownerId: null,
  rev: 1,
  deleted: false,
  renderer: 'lottie',
  staticPath: `reacts/${reactId}.png`,
  animationPath: `reacts/${reactId}.json`,
  sha256: 'a'.repeat(64),
  parts: {},
  ...over,
});

const harnesses: Harness[] = [];
afterEach(async () => { await Promise.all(harnesses.splice(0).map((h) => h.dispose())); });

describe.each([
  ['sqlite', async () => sqlite()],
  ['indexeddb', indexeddb],
  ['dal', dal],
] as const)('reaction storage: %s', (_name, make) => {
  const setup = async () => {
    const h = await make();
    harnesses.push(h);
    return h;
  };

  // A log row of chat 1, message `m` (default 42), at seq `seq`; `at` is the time the row's `reacted_at` is made from.
  const at = (n: number) => new Date(Date.UTC(2026, 11, 3, 10, 0, n)).toISOString();
  const add = (seq: number, user: string, key = 'heart', m = 42): LogRow => ({ seq, msg: m, user, key, op: 'add', amount: 1, at: at(seq) });
  const clear = (seq: number, user: string, amount: number, key = 'heart', m = 42): LogRow => ({ seq, msg: m, user, key, op: 'clear', amount, at: at(seq) });
  const other = (seq: number) => msg(1, seq);
  const mineMsg = (seq: number): StoredMessage => ({ ...msg(1, seq), sender: 'bob' });
  const byKey = (a: { userId: string; reactKey: string }, b: { userId: string; reactKey: string }) =>
    (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : a.reactKey < b.reactKey ? -1 : a.reactKey > b.reactKey ? 1 : 0);

  it('a stored message starts with no reactions; the log rows give its counts and rev, which survive reopen and the message arriving again', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42)], 42);
    expect(await h.store.messageReacts(1, 42)).toEqual({ rows: [], reactionRev: 0, playedRev: 0 });
    const rows = [add(3, 'tom'), add(4, 'tom'), add(5, 'tom'), add(6, 'huy'), add(7, 'tom', 'laugh'), add(9, 'bob')];
    await h.store.applyReactLog(1, rows, 9);
    await h.append(1, [msg(1, 42)], 42);
    await h.reopen();
    // Totals (user ''), and one row per member and emoji (mine, bob, among them).
    expect(await h.store.messageReacts(1, 42)).toEqual({
      rows: [
        { userId: '', reactKey: 'heart', count: 5 }, { userId: '', reactKey: 'laugh', count: 1 }, { userId: 'bob', reactKey: 'heart', count: 1 },
        { userId: 'huy', reactKey: 'heart', count: 1 }, { userId: 'tom', reactKey: 'heart', count: 3 }, { userId: 'tom', reactKey: 'laugh', count: 1 },
      ].sort(byKey),
      reactionRev: 9,
      playedRev: 0,
    });
    expect(await h.store.messageReacts(1, 99)).toBeNull();
  });

  // reaction_played_rev: the seq the receiver has already played.
  it('a message is stored with playedRev 0, whatever arrives again', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42)], 42);
    await h.store.markReactionPlayed(1, 42, 6);
    await h.append(1, [msg(1, 42)], 42);
    expect((await h.store.messageReacts(1, 42))?.playedRev).toBe(6);
  });

  it('markReactionPlayed keeps the max', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42)], 42);
    await h.store.markReactionPlayed(1, 42, 7);
    await h.store.markReactionPlayed(1, 42, 5);
    expect((await h.store.messageReacts(1, 42))?.playedRev).toBe(7);
    await h.reopen();
    expect((await h.store.messageReacts(1, 42))?.playedRev).toBe(7);
  });

  it('markReactionPlayed on an unknown message is a no-op', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42)], 42);
    await h.store.markReactionPlayed(1, 99, 3);
    await h.store.markReactionPlayed(2, 42, 3);
    expect(await h.store.messageReacts(1, 99)).toBeNull();
    expect(await h.store.messageReacts(2, 42)).toBeNull();
    expect((await h.store.messageReacts(1, 42))?.playedRev).toBe(0);
  });

  it('messageReacts returns playedRev alongside the counts, untouched by newer rows', async () => {
    const h = await setup();
    await h.append(1, [other(42)], 42);
    await h.store.applyReactLog(1, [add(5, 'tom')], 5);
    await h.store.applyReactLog(1, [add(6, 'tom')], 6);
    await h.store.markReactionPlayed(1, 42, 5);
    expect(await h.store.messageReacts(1, 42)).toEqual({ rows: [{ userId: '', reactKey: 'heart', count: 2 }, { userId: 'tom', reactKey: 'heart', count: 2 }], reactionRev: 6, playedRev: 5 });
  });

  it('rejects an invalid played revision', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42)], 42);
    await expect(h.store.markReactionPlayed(1, 42, -1)).rejects.toThrow();
    await expect(h.store.markReactionPlayed(1, 42, 1.5)).rejects.toThrow();
  });

  // ---- applyReactLog: one rule for every page of the log ----

  it('applyReactLog of two pages is one fold: the same counts and rev as all the rows at once, and the cursor is where the last page left it', async () => {
    const all = [add(1, 'tom'), add(2, 'bob'), add(3, 'tom', 'laugh'), clear(4, 'tom', 1), add(5, 'huy'), add(6, 'bob'), clear(7, 'bob', 1)];
    const paged = await setup();
    await paged.append(1, [other(42)], 42);
    await paged.store.applyReactLog(1, all.slice(0, 3), 3);
    await paged.store.applyReactLog(1, all.slice(3), 7);
    const whole = await setup();
    await whole.append(1, [other(42)], 42);
    await whole.store.applyReactLog(1, all, 7);
    expect(await paged.store.messageReacts(1, 42)).toEqual(await whole.store.messageReacts(1, 42));
    expect((await paged.store.messageReacts(1, 42))?.rows).toEqual([
      { userId: '', reactKey: 'heart', count: 2 }, { userId: '', reactKey: 'laugh', count: 1 }, { userId: 'bob', reactKey: 'heart', count: 1 }, { userId: 'huy', reactKey: 'heart', count: 1 }, { userId: 'tom', reactKey: 'laugh', count: 1 },
    ].sort(byKey));
    expect(await paged.store.reactLastSeq(1)).toBe(7);
    await paged.reopen();
    expect(await paged.store.reactLastSeq(1)).toBe(7);
    expect((await paged.store.messageReacts(1, 42))?.reactionRev).toBe(7);
  });

  it('react_last_seq never goes down, and a page applied twice changes nothing (seq <= reaction_rev is skipped)', async () => {
    const h = await setup();
    await h.append(1, [other(42)], 42);
    expect(await h.store.reactLastSeq(1)).toBe(0);
    const page = [add(10, 'tom'), add(11, 'tom')];
    await h.store.applyReactLog(1, page, 11);
    const before = await h.store.messageReacts(1, 42);
    expect(await h.store.applyReactLog(1, page, 11)).toEqual([]);
    expect(await h.store.applyReactLog(1, [add(5, 'huy')], 5)).toEqual([]);
    expect(await h.store.reactLastSeq(1)).toBe(11);
    expect(await h.store.messageReacts(1, 42)).toEqual(before);
  });

  it('applyReactLog skips a message this device does not store and applies the rest of the page; the cursor still moves', async () => {
    const h = await setup();
    await h.append(1, [other(42), other(44)], 44);
    const applied = await h.store.applyReactLog(1, [add(2, 'tom', 'heart', 42), add(3, 'tom', 'heart', 43), add(4, 'tom', 'fire', 44)], 4);
    expect(applied.map((a) => a.serverId)).toEqual([42, 44]);
    expect(await h.store.messageReacts(1, 43)).toBeNull();
    expect((await h.store.messageReacts(1, 44))?.reactionRev).toBe(4);
    expect(await h.store.reactLastSeq(1)).toBe(4);
  });

  it('who rows on every message, mine or not, with reacted_at from the row, and a clear takes them down', async () => {
    const h = await setup();
    await h.append(1, [other(42), mineMsg(43)], 43);
    const rows = (m: number) => [add(1, 'alice', 'heart', m), add(2, 'alice', 'heart', m), add(3, 'bob', 'heart', m)];
    await h.store.applyReactLog(1, [...rows(42), ...rows(43).map((r) => ({ ...r, seq: r.seq + 10 }))], 13);
    expect((await h.store.messageReacts(1, 42))?.rows).toEqual([{ userId: '', reactKey: 'heart', count: 3 }, { userId: 'alice', reactKey: 'heart', count: 2 }, { userId: 'bob', reactKey: 'heart', count: 1 }]);
    expect((await h.store.messageReacts(1, 43))?.rows).toEqual([
      { userId: '', reactKey: 'heart', count: 3 }, { userId: 'alice', reactKey: 'heart', count: 2 }, { userId: 'bob', reactKey: 'heart', count: 1 },
    ]);
    await h.store.applyReactLog(1, [clear(14, 'alice', 2, 'heart', 43)], 14);
    expect((await h.store.messageReacts(1, 43))?.rows).toEqual([{ userId: '', reactKey: 'heart', count: 1 }, { userId: 'bob', reactKey: 'heart', count: 1 }]);
  });

  it('a clear below 0 clamps to 0 (a count never goes negative), and a row that cannot be stored writes nothing, not even the cursor', async () => {
    const h = await setup();
    await h.append(1, [other(42), other(43)], 43);
    const applied = await h.store.applyReactLog(1, [add(1, 'tom'), clear(2, 'tom', 3)], 2);
    expect(applied).toMatchObject([{ serverId: 42, rev: 2, added: [], mismatch: 1 }]);
    expect((await h.store.messageReacts(1, 42))?.rows).toEqual([]);
    await expect(h.store.applyReactLog(1, [add(3, 'tom', 'heart', 42), { ...add(4, 'tom', 'heart', 43), amount: -1 }], 4)).rejects.toThrow();
    expect((await h.store.messageReacts(1, 42))?.reactionRev).toBe(2);
    expect(await h.store.reactLastSeq(1)).toBe(2);
  });

  it('sets last_react_sync_at in the same transaction as the rows and the cursor', async () => {
    const h = await setup();
    await h.append(1, [other(42), other(43)], 43);
    await expect(h.store.applyReactLog(1, [add(2, 'tom', 'heart', 42), { ...add(3, 'tom', 'heart', 43), key: '' }], 3, { syncedAt: 1_700_000_000_000 })).rejects.toThrow();
    expect((await h.store.messageReacts(1, 42))?.reactionRev).toBe(0);
    expect(await h.store.reactLastSeq(1)).toBe(0);
    expect(await h.store.dueReactChats(1_800_000_000_000, 10)).toEqual([{ conv: 1, lastReactSyncAt: null }]);
    await h.store.applyReactLog(1, [add(2, 'tom')], 2, { syncedAt: 1_700_000_000_000 });
    expect(await h.store.dueReactChats(1_800_000_000_000, 10)).toEqual([{ conv: 1, lastReactSyncAt: 1_700_000_000_000 }]);
    await h.reopen();
    expect(await h.store.dueReactChats(1_800_000_000_000, 10)).toEqual([{ conv: 1, lastReactSyncAt: 1_700_000_000_000 }]);
  });

  it('returns added emojis only when asked to play and only what the pill animates; nothing for a clear (marked cleared), a tap of this device or a seq already played', async () => {
    const h = await setup();
    await h.append(1, [mineMsg(42), other(43)], 43);
    // Not asked to play (the first pull of a chat): nothing animates.
    expect(await h.store.applyReactLog(1, [add(1, 'tom', '👍')], 1)).toEqual([{ conv: 1, serverId: 42, rev: 1, added: [] }]);
    // My message: any member's tap plays.
    expect(await h.store.applyReactLog(1, [add(2, 'tom', '👍')], 2, { play: true })).toEqual([{ conv: 1, serverId: 42, rev: 2, added: ['👍'] }]);
    expect(await h.store.applyReactLog(1, [add(3, 'tom', '😂')], 3, { play: true })).toMatchObject([{ added: ['😂'] }]);
    expect(await h.store.applyReactLog(1, [clear(4, 'tom', 2, '👍')], 4, { play: true })).toEqual([{ conv: 1, serverId: 42, rev: 4, added: [], cleared: true }]);
    // A tap of this device (the server names its clientReactId only to this device) drew itself: it never plays from the log.
    expect(await h.store.applyReactLog(1, [{ ...add(5, 'bob', '👍'), clientReactId: 'd1-5' }], 5, { play: true })).toEqual([{ conv: 1, serverId: 42, rev: 5, added: [] }]);
    // My tap from my other device plays here.
    expect(await h.store.applyReactLog(1, [add(6, 'bob', '😮')], 6, { play: true })).toEqual([{ conv: 1, serverId: 42, rev: 6, added: ['😮'] }]);
    await h.store.markReactionPlayed(1, 42, 9);
    expect(await h.store.applyReactLog(1, [add(8, 'tom', '👍')], 8, { play: true })).toEqual([{ conv: 1, serverId: 42, rev: 8, added: [] }]);
    // alice's message: another member's tap does not animate here; alice's own tap on it does, and so does mine from another device.
    expect(await h.store.applyReactLog(1, [add(10, 'tom', '👍', 43)], 10, { play: true })).toEqual([{ conv: 1, serverId: 43, rev: 10, added: [] }]);
    expect(await h.store.applyReactLog(1, [add(11, 'alice', '👍', 43)], 11, { play: true })).toEqual([{ conv: 1, serverId: 43, rev: 11, added: ['👍'] }]);
    expect(await h.store.applyReactLog(1, [add(12, 'bob', '😂', 43)], 12, { play: true })).toEqual([{ conv: 1, serverId: 43, rev: 12, added: ['😂'] }]);
  });

  it('markReactStale marks only the messages the device holds; marking twice is one mark; applyReactLog clears react_stale of what it applies', async () => {
    const h = await setup();
    await h.append(1, [other(42), mineMsg(43), mineMsg(44)], 44);
    await h.store.applyReactLog(1, [add(1, 'tom', 'heart', 43), add(2, 'tom', 'heart', 44)], 2);
    await h.store.markReactStale(1, [42, 43, 44, 99]);
    expect(await h.store.staleReacts(1)).toEqual([{ serverId: 42, rev: 0 }, { serverId: 43, rev: 1 }, { serverId: 44, rev: 2 }]);
    await h.store.markReactStale(1, [43]);
    expect(await h.store.staleReacts(1)).toEqual([{ serverId: 42, rev: 0 }, { serverId: 43, rev: 1 }, { serverId: 44, rev: 2 }]);
    await h.store.applyReactLog(1, [add(3, 'tom', 'heart', 43)], 3);
    expect((await h.store.staleReacts(1)).map((r) => r.serverId)).toEqual([42, 44]);
  });

  it('markReactResync marks the chat\'s messages stale and moves the cursor to log_start_seq - 1; the next page folds on top of what is held', async () => {
    const h = await setup();
    await h.append(1, [other(42), mineMsg(43)], 43);
    await h.append(2, [msg(2, 7)], 7);
    await h.store.applyReactLog(1, [add(1, 'tom', 'heart', 42), add(2, 'tom', 'heart', 43)], 2);
    await h.store.markReactStale(1, [43]);
    await h.store.markReactResync(1, 100);
    expect(await h.store.reactLastSeq(1)).toBe(99);
    expect(await h.store.staleReacts(1)).toEqual([{ serverId: 42, rev: 1 }, { serverId: 43, rev: 2 }]);
    expect(await h.store.staleReacts(2)).toEqual([]);
    expect(await h.store.reactLastSeq(2)).toBe(0);
    await h.store.applyReactLog(1, [add(101, 'huy', 'heart', 42)], 101);
    expect((await h.store.messageReacts(1, 42))?.rows).toEqual([{ userId: '', reactKey: 'heart', count: 2 }, { userId: 'huy', reactKey: 'heart', count: 1 }, { userId: 'tom', reactKey: 'heart', count: 1 }]);
    expect((await h.store.staleReacts(1)).map((r) => r.serverId)).toEqual([43]);
    await h.reopen();
    expect(await h.store.reactLastSeq(1)).toBe(101);
  });

  it('a log row for a message stored later: history shows its count at the cursor, nothing is pulled again, and a replayed page does not double it', async () => {
    const h = await setup();
    await h.append(1, [other(42)], 42);
    const log = [add(1, 'tom', 'heart', 40), add(2, 'tom', 'heart', 42), add(3, 'huy', 'heart', 42)];
    await h.store.applyReactLog(1, log, 3);
    expect(await h.store.messageReacts(1, 40)).toBeNull();
    // Message 40 is new to this device: its rows were folded while it was not stored. The cursor stays.
    await h.history(1, [other(40), other(42)], 40);
    expect(await h.store.reactLastSeq(1)).toBe(3);
    expect(await h.store.messageReacts(1, 40)).toEqual({ rows: [{ userId: '', reactKey: 'heart', count: 1 }, { userId: 'tom', reactKey: 'heart', count: 1 }], reactionRev: 3, playedRev: 0 });
    await h.store.applyReactLog(1, log, 3);
    expect((await h.store.messageReacts(1, 40))?.rows).toEqual([{ userId: '', reactKey: 'heart', count: 1 }, { userId: 'tom', reactKey: 'heart', count: 1 }]);
    expect((await h.store.messageReacts(1, 42))?.rows).toEqual([{ userId: '', reactKey: 'heart', count: 2 }, { userId: 'huy', reactKey: 'heart', count: 1 }, { userId: 'tom', reactKey: 'heart', count: 1 }]);
  });

  it('rows for an unknown message never animate and are not reported as applied', async () => {
    const h = await setup();
    await h.append(1, [other(42)], 42);
    // alice wrote message 42: her own tap on it animates.
    const applied = await h.store.applyReactLog(1, [add(5, 'tom', 'heart', 777), add(6, 'alice', 'heart', 42)], 6, { play: true });
    expect(applied).toEqual([{ conv: 1, serverId: 42, rev: 6, added: ['heart'] }]);
  });

  it('knownRevs answers the stored rev (seq of the last applied row) of the messages this device holds', async () => {
    const h = await setup();
    await h.append(1, [other(42), other(43)], 43);
    await h.store.applyReactLog(1, [add(6, 'tom', 'heart', 43)], 6);
    expect((await h.store.knownRevs(1, [42, 43, 99])).sort((a, b) => a.msg - b.msg)).toEqual([{ msg: 42, rev: 0 }, { msg: 43, rev: 6 }]);
  });

  it('reactStates hands out the stored rows and seq to fold in memory: the same result as the store\'s own fold', async () => {
    const h = await setup();
    await h.append(1, [other(42), mineMsg(43)], 43);
    await h.store.applyReactLog(1, [add(1, 'tom', 'heart', 42), add(2, 'bob', 'heart', 42), add(3, 'tom', 'heart', 43)], 3);
    const states = await h.store.reactStates(1, [42, 43, 99]);
    expect(states.map((s) => [s.msg, s.rev, s.mine])).toEqual([[42, 2, false], [43, 3, true]]);
    expect(states[0]!.rows.map((r) => [r.userId, r.reactKey, r.count])).toEqual([['', 'heart', 2], ['bob', 'heart', 1], ['tom', 'heart', 1]]);
    expect(states[1]!.rows.find((r) => r.userId === 'tom')?.reactedAt).toBe(Date.parse(at(3)));
  });

  it('dueReactChats: never-synced first, then the oldest, only those last synced more than 24 h ago', async () => {
    const h = await setup();
    const now = 1_800_000_000_000;
    const DAY = 86_400_000;
    await h.append(1, [msg(1, 1)], 1);
    await h.append(2, [msg(2, 1)], 1);
    await h.append(3, [msg(3, 1)], 1);
    await h.append(4, [msg(4, 1)], 1);
    await h.append(5, [msg(5, 1)], 1);
    await h.store.applyReactLog(2, [], 0, { syncedAt: now - 3 * DAY });
    await h.store.applyReactLog(3, [], 0, { syncedAt: now - DAY - 1 });
    await h.store.applyReactLog(4, [], 0, { syncedAt: now - 2 * DAY });
    await h.store.applyReactLog(5, [], 0, { syncedAt: now - DAY + 1_000 });
    expect(await h.store.dueReactChats(now, 10)).toEqual([
      { conv: 1, lastReactSyncAt: null }, { conv: 2, lastReactSyncAt: now - 3 * DAY }, { conv: 4, lastReactSyncAt: now - 2 * DAY }, { conv: 3, lastReactSyncAt: now - DAY - 1 },
    ]);
    expect((await h.store.dueReactChats(now, 2)).map((c) => c.conv)).toEqual([1, 2]);
  });

  it('members upsert per conversation and round-trip after reopen', async () => {
    const h = await setup();
    await h.store.upsertMembers(1, [{ userId: 'tom', name: 'Tom' }, { userId: 'huy', name: 'Huy' }]);
    await h.store.upsertMembers(1, [{ userId: 'tom', name: 'Tom N.' }]);
    await h.store.upsertMembers(2, [{ userId: 'an', name: 'An' }]);
    await h.reopen();
    expect(await h.store.members(1)).toEqual([{ userId: 'huy', name: 'Huy' }, { userId: 'tom', name: 'Tom N.' }]);
    expect(await h.store.members(3)).toEqual([]);
  });

  it('conversations upsert by convId and round-trip after reopen', async () => {
    const h = await setup();
    await h.store.upsertConversations([conv(2), conv(1, { kind: 'direct', title: null, peerUser: 'bob', peerName: 'Bob B', memberCount: 2 })]);
    await h.store.upsertConversations([conv(2, { title: 'Renamed', memberCount: 4 })]);
    await h.reopen();
    expect(await h.store.conversations()).toEqual([
      conv(1, { kind: 'direct', title: null, peerUser: 'bob', peerName: 'Bob B', memberCount: 2 }),
      conv(2, { title: 'Renamed', memberCount: 4 }),
    ]);
  });

  it('reacts upsert by reactKey and round-trip after reopen, ordered by reactId', async () => {
    const h = await setup();
    await h.store.upsertReacts([react('r2'), react('r1', { animationPath: null, ownerId: 'alice', deleted: true })]);
    await h.store.upsertReacts([react('r2', { reactId: 'r3', rev: 2, name: 'Renamed' })]);
    await h.reopen();
    expect(await h.store.reacts()).toEqual([react('r1', { animationPath: null, ownerId: 'alice', deleted: true }), react('r2', { reactId: 'r3', rev: 2, name: 'Renamed' })]);
  });

  it('a replace with new bytes clears the still; the same bytes keep it; an older version is ignored', async () => {
    const h = await setup();
    await h.store.upsertReacts([react('r1', { rev: 2 }), react('r2')]);
    // rev + 1 with the same sha256 (a delete): the still stays.
    await h.store.upsertReacts([react('r1', { rev: 3, staticPath: null, deleted: true })]);
    // rev + 1 with new bytes (a replace): the still is cleared, to be downloaded again.
    await h.store.upsertReacts([react('r2', { rev: 2, staticPath: null, sha256: 'b'.repeat(64) })]);
    // An older version (a slow lookup answered late) changes nothing.
    await h.store.upsertReacts([react('r2', { rev: 1, staticPath: null, name: 'Old' })]);
    const byKey = new Map((await h.store.reacts()).map((r) => [r.reactKey, r]));
    expect(byKey.get('key-r1')).toEqual(react('r1', { rev: 3, deleted: true }));
    expect(byKey.get('key-r2')).toEqual(react('r2', { rev: 2, staticPath: null, sha256: 'b'.repeat(64) }));
  });

  const part = (n: number, over: Partial<NonNullable<ReactRecord['parts']['idle']>> = {}) => ({ mediaId: `media-${n}`, sha256: String(n).repeat(64).slice(0, 64), bytes: 100 * n, ...over });

  it('json_set keeps both parts: two setReactPart calls on different parts of one react both survive', async () => {
    const h = await setup();
    await h.store.upsertReacts([react('r1', { parts: { idle: part(1), hover: part(2) } })]);
    expect(await h.store.setReactPart('key-r1', 1, 'idle', 'p/idle.png')).toBe(true);
    expect(await h.store.setReactPart('key-r1', 1, 'hover', 'p/hover.png')).toBe(true);
    const parts = (await h.store.reacts())[0]?.parts;
    expect(parts).toEqual({ idle: { ...part(1), localPath: 'p/idle.png' }, hover: { ...part(2), localPath: 'p/hover.png' } });
    await h.reopen();
    expect((await h.store.reacts())[0]?.parts).toEqual(parts);
  });

  it('stale rev writes nothing: setReactPart for an older rev, a missing react or a part the react has returns false', async () => {
    const h = await setup();
    await h.store.upsertReacts([react('r1', { rev: 2, parts: { idle: part(1) } })]);
    expect(await h.store.setReactPart('key-r1', 1, 'idle', 'p/old.png')).toBe(false);
    expect(await h.store.setReactPart('key-missing', 2, 'idle', 'p/x.png')).toBe(false);
    expect(await h.store.setReactPart('key-r1', 2, 'effect', 'p/x.png')).toBe(false);
    expect((await h.store.reacts())[0]?.parts).toEqual({ idle: part(1) });
    expect(await h.store.setReactPart('key-r1', 2, 'idle', 'p/new.png')).toBe(true);
  });

  it('setReactPart with null clears the path (the file is gone); only at that rev, and a same-rev upsert does not bring it back', async () => {
    const h = await setup();
    await h.store.upsertReacts([react('r1', { rev: 2, parts: { idle: part(1), hover: part(2) } })]);
    await h.store.setReactPart('key-r1', 2, 'idle', 'p/idle.png');
    await h.store.setReactPart('key-r1', 2, 'hover', 'p/hover.png');
    expect(await h.store.setReactPart('key-r1', 1, 'idle', null)).toBe(false);
    expect(await h.store.setReactPart('key-r1', 2, 'idle', null)).toBe(true);
    expect((await h.store.reacts())[0]?.parts).toEqual({ idle: part(1), hover: { ...part(2), localPath: 'p/hover.png' } });
    await h.store.upsertReacts([react('r1', { rev: 2, parts: { idle: part(1), hover: part(2) } })]);
    await h.reopen();
    expect((await h.store.reacts())[0]?.parts).toEqual({ idle: part(1), hover: { ...part(2), localPath: 'p/hover.png' } });
  });

  it('same-rev upsert keeps local paths', async () => {
    const h = await setup();
    await h.store.upsertReacts([react('r1', { rev: 2, parts: { idle: part(1), hover: part(2) } })]);
    await h.store.setReactPart('key-r1', 2, 'idle', 'p/idle.png');
    await h.store.upsertReacts([react('r1', { rev: 2, name: 'Renamed', parts: { idle: part(1), hover: part(2) } })]);
    expect((await h.store.reacts())[0]?.parts).toEqual({ idle: { ...part(1), localPath: 'p/idle.png' }, hover: part(2) });
  });

  it('new-rev upsert clears local paths', async () => {
    const h = await setup();
    await h.store.upsertReacts([react('r1', { rev: 2, parts: { idle: part(1) } })]);
    await h.store.setReactPart('key-r1', 2, 'idle', 'p/idle.png');
    await h.store.upsertReacts([react('r1', { rev: 3, sha256: 'b'.repeat(64), parts: { idle: part(3) } })]);
    expect((await h.store.reacts())[0]?.parts).toEqual({ idle: part(3) });
    expect(await h.store.setReactPart('key-r1', 2, 'idle', 'p/late.png')).toBe(false);
  });

  it('My reacts are the owner\'s reacts that are not deleted', async () => {
    const h = await setup();
    await h.store.upsertReacts([
      react('r1'), react('r2', { ownerId: 'alice' }), react('r3', { ownerId: 'bob' }), react('r4', { ownerId: 'alice', deleted: true }), react('r5', { ownerId: 'alice' }),
    ]);
    expect((await h.store.myReacts('alice')).map((r) => r.reactKey)).toEqual(['key-r2', 'key-r5']);
    expect(await h.store.myReacts('carol')).toEqual([]);
  });

  it('react uploads: newest first, updated in place, survive reopen; ready moves one into reacts', async () => {
    const h = await setup();
    const upload = (uploadId: string, createdAt: number, over: Partial<ReactUploadRecord> = {}): ReactUploadRecord => ({
      uploadId, name: `N ${uploadId}`, filePath: `/kept/${uploadId}`, sha256: 'c'.repeat(64), replacesKey: null, status: 'uploading', error: null, createdAt, ...over,
    });
    await h.store.saveReactUpload(upload('u1', 10));
    await h.store.saveReactUpload(upload('u2', 20, { replacesKey: 'key-r9' }));
    await h.store.saveReactUpload(upload('u1', 10, { status: 'rejected', error: 'too_big', filePath: null }));
    await h.reopen();
    expect(await h.store.reactUploads()).toEqual([upload('u2', 20, { replacesKey: 'key-r9' }), upload('u1', 10, { status: 'rejected', error: 'too_big', filePath: null })]);
    await h.store.finishReactUpload('u2', react('r9', { ownerId: 'me', rev: 2, staticPath: 'media/x' }));
    await h.store.deleteReactUpload('u1');
    expect(await h.store.reactUploads()).toEqual([]);
    expect(await h.store.myReacts('me')).toEqual([react('r9', { ownerId: 'me', rev: 2, staticPath: 'media/x' })]);
  });

  it('the catalogue cursor is saved with its rows and survives reopen', async () => {
    const h = await setup();
    expect(await h.store.reactsRev()).toBe(0);
    await h.store.upsertReacts([react('r1')], 42);
    await h.store.upsertReacts([react('r2')]);
    await h.reopen();
    expect(await h.store.reactsRev()).toBe(42);
    expect((await h.store.reacts()).length).toBe(2);
  });
});

describe('reaction storage: sqlite only', () => {
  it('My reacts reads through the reacts_owner index', async () => {
    const h = sqlite();
    harnesses.push(h);
    await h.store.upsertReacts([react('r1', { ownerId: 'alice' })]);
    const raw = new DatabaseSync(h.file);
    try {
      const plan = raw.prepare("EXPLAIN QUERY PLAN SELECT react_key FROM reacts WHERE owner_id = 'alice' AND deleted = 0 ORDER BY react_id").all() as { detail: string }[];
      expect(plan.map((p) => p.detail).join(' ')).toContain('reacts_owner');
    } finally {
      raw.close();
    }
  });

  it('stores conversation titles and peer names encrypted', async () => {
    const h = sqlite();
    harnesses.push(h);
    await h.store.upsertConversations([conv(1, { title: 'Secret title', peerName: 'Secret name' })]);
    const raw = new DatabaseSync(h.file);
    try {
      const row = raw.prepare('SELECT title_enc, peer_name_enc FROM conversations').get() as { title_enc: Uint8Array; peer_name_enc: Uint8Array };
      expect(Buffer.from(row.title_enc).includes('Secret title')).toBe(false);
      expect(Buffer.from(row.peer_name_enc).includes('Secret name')).toBe(false);
    } finally {
      raw.close();
    }
  });

  it('stores member names encrypted, bound to their conversation and user', async () => {
    const h = sqlite();
    harnesses.push(h);
    await h.store.upsertMembers(1, [{ userId: 'tom', name: 'Secret name' }]);
    const raw = new DatabaseSync(h.file);
    try {
      const row = raw.prepare('SELECT name_enc FROM members').get() as { name_enc: Uint8Array };
      expect(Buffer.from(row.name_enc).includes('Secret name')).toBe(false);
      // A ciphertext moved to another member does not open: that row is skipped, not misread.
      raw.prepare("INSERT INTO members VALUES (1, 'huy', ?)").run(row.name_enc);
    } finally {
      raw.close();
    }
    expect(await h.store.members(1)).toEqual([{ userId: 'tom', name: 'Secret name' }]);
  });
});

// KR1 report, dal row: this suite is the DAL conformance check (the same cases on SQLite, IndexedDB and the desktop
// DAL). Recorded from the finished suite, so a filtered run (-t) that ran nothing leaves earlier evidence alone.
// Vitest passes the suite second; its first argument must be a destructured fixtures object, here unused.
// eslint-disable-next-line no-empty-pattern
afterAll(({}, suite) => {
  const states: string[] = [];
  const walk = (s: RunnerTestSuite) => {
    for (const t of s.tasks) {
      if (t.type === 'suite') walk(t);
      else if (t.mode === 'run') states.push(t.result?.state ?? 'none');
    }
  };
  walk(suite as RunnerTestSuite);
  if (states.length === 0) return;
  const passed = states.filter((x) => x === 'pass').length;
  recordCheck({
    row: 'dal',
    name: 'conformance',
    measured: `${passed}/${states.length} storage cases on SQLite, IndexedDB and the desktop DAL`,
    threshold: 'every case passes on every adapter',
    status: passed === states.length ? 'pass' : 'fail',
    tier: 'vitest',
  });
});
