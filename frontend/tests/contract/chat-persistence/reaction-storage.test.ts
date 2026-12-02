// The device's reaction cache (v10): what each message stores beside its set, member names, the chat list and the react
// catalogue. The same cases run against SQLite, IndexedDB and the desktop DAL. The reaction rows themselves are written by
// applyUpdates / saveHistory (cases C42-C47).
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { RunnerTestSuite } from 'vitest';
import { recordCheck } from '../../helpers/reaction/report';
import type { ReactionCache } from '../../../src/chat/application/reaction-cache';
import { createBlobSourceRegistry } from '../../../src/chat/adapters/storage/blob-source-registry';
import { openChatPersistence } from '../../../src/chat/adapters/storage/dal-store';
import { openIndexedDbStore, type IndexedDbStore } from '../../../src/chat/adapters/storage/indexeddb-store';
import { openChatDatabase, type ChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { createLogger } from '../../../src/platform/logger';
import type { ConversationRecord, PulledMsg, ReactRecord, ReactSet, ReactUploadRecord, StoredMessage } from '../../../src/shared/domain/chat-domain';
import { openDalLink, type DalLink } from '../../helpers/dal-link';
import { batch, msg } from './cases';

interface Harness {
  store: ReactionCache;
  /** Stores messages and the conv's cursor through the existing append path. */
  append(convId: number, messages: StoredMessage[], cursor: number): Promise<void>;
  /** Stores full reaction sets through applyUpdates (the one writer, §8.8). */
  applySets(sets: ReactSet[]): Promise<void>;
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
    setReactStill: async (k, rev, path) => db.reactions.setReactStill(k, rev, path),
    reactUploads: async () => db.reactions.reactUploads(),
    saveReactUpload: async (r) => db.reactions.saveReactUpload(r),
    deleteReactUpload: async (id) => db.reactions.deleteReactUpload(id),
    finishReactUpload: async (id, react) => db.reactions.finishReactUpload(id, react),
    markReactionPlayed: async (c, s, rev) => db.reactions.markReactionPlayed(c, s, rev),
    applyReactState: async (c, msgs, opts) => db.reactions.applyReactState(c, msgs, opts),
    markReactStale: async (c, items) => db.reactions.markReactStale(c, items),
    staleReacts: async (c) => db.reactions.staleReacts(c),
    reactBadge: async (c) => db.reactions.reactBadge(c),
    dueReactChats: async (now, limit) => db.reactions.dueReactChats(now, limit),
    knownRevs: async (c, ids) => db.reactions.knownRevs(c, ids),
  };
  return {
    file,
    store,
    async append(convId, messages, cursor) {
      db.appendPage({ convId, messages, meta: { convId, cursor, lastSeq: Math.max(cursor, ...messages.map((m) => m.serverId)), readSeq: 0 } });
    },
    async applySets(sets) {
      db.applyUpdates({ messages: [], syncedIds: new Map(), pts: 1, reactSets: sets });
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
    setReactStill: (k, rev, path) => current.setReactStill(k, rev, path),
    reactUploads: () => current.reactUploads(),
    saveReactUpload: (r) => current.saveReactUpload(r),
    deleteReactUpload: (id) => current.deleteReactUpload(id),
    finishReactUpload: (id, react) => current.finishReactUpload(id, react),
    markReactionPlayed: (c, s, rev) => current.markReactionPlayed(c, s, rev),
    applyReactState: (c, msgs, opts) => current.applyReactState(c, msgs, opts),
    markReactStale: (c, items) => current.markReactStale(c, items),
    staleReacts: (c) => current.staleReacts(c),
    reactBadge: (c) => current.reactBadge(c),
    dueReactChats: (now, limit) => current.dueReactChats(now, limit),
    knownRevs: (c, ids) => current.knownRevs(c, ids),
  };
  return {
    store,
    async append(convId, messages, cursor) {
      expect((await current.append(batch(convId, messages, cursor))).ok).toBe(true);
    },
    async applySets(sets) {
      await current.applyUpdates({ messages: [], syncedIds: new Map(), pts: 1, reactSets: sets });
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
    setReactStill: (k, rev, path) => reaction().setReactStill(k, rev, path),
    reactUploads: () => reaction().reactUploads(),
    saveReactUpload: (r) => reaction().saveReactUpload(r),
    deleteReactUpload: (id) => reaction().deleteReactUpload(id),
    finishReactUpload: (id, react) => reaction().finishReactUpload(id, react),
    markReactionPlayed: (c, s, rev) => reaction().markReactionPlayed(c, s, rev),
    applyReactState: (c, msgs, opts) => reaction().applyReactState(c, msgs, opts),
    markReactStale: (c, items) => reaction().markReactStale(c, items),
    staleReacts: (c) => reaction().staleReacts(c),
    reactBadge: (c) => reaction().reactBadge(c),
    dueReactChats: (now, limit) => reaction().dueReactChats(now, limit),
    knownRevs: (c, ids) => reaction().knownRevs(c, ids),
  };
  return {
    store,
    async append(convId, messages, cursor) {
      expect((await current.append(batch(convId, messages, cursor))).ok).toBe(true);
    },
    async applySets(sets) {
      await current.applyUpdates({ messages: [], syncedIds: new Map(), pts: 1, reactSets: sets });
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

  const heart = (count: number) => [{ userId: 'tom', reactKey: 'heart', count }];

  it('a stored message starts with no reactions; its set and rev come from applyUpdates and survive reopen and the message arriving again', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42)], 42);
    expect(await h.store.messageReacts(1, 42)).toEqual({ rows: [], reactionRev: 0, playedRev: 0 });
    await h.applySets([{ convId: 1, serverId: 42, rev: 4, rows: [{ userId: 'tom', reactKey: 'heart', count: 7 }, { userId: 'huy', reactKey: 'heart', count: 1 }, { userId: 'tom', reactKey: 'laugh', count: 1 }] }]);
    await h.append(1, [msg(1, 42)], 42);
    await h.reopen();
    // A set a message row carries is kept as totals (user ''), and mine (bob) when I am among the reactors.
    expect(await h.store.messageReacts(1, 42)).toEqual({
      rows: [{ userId: '', reactKey: 'heart', count: 8 }, { userId: '', reactKey: 'laugh', count: 1 }],
      reactionRev: 4,
      playedRev: 0,
    });
    expect(await h.store.messageReacts(1, 99)).toBeNull();
  });

  // reaction_played_rev: the revision the receiver has already played. A message's first copy sets it to the
  // reaction revision it arrived with, so reactions that were already there never play.
  const wire = (seq: number, reactionRev: number): StoredMessage => ({ ...msg(1, seq), reactionRev });

  it('first insert sets playedRev to its reactionRev', async () => {
    const h = await setup();
    await h.append(1, [wire(42, 4), msg(1, 43)], 43);
    expect(await h.store.messageReacts(1, 42)).toEqual({ rows: [], reactionRev: 0, playedRev: 4 });
    expect((await h.store.messageReacts(1, 43))?.playedRev).toBe(0); // a message I sent starts at 0
    await h.reopen();
    expect((await h.store.messageReacts(1, 42))?.playedRev).toBe(4);
  });

  it('re-insert does not move playedRev', async () => {
    const h = await setup();
    await h.append(1, [wire(42, 4)], 42);
    await h.append(1, [wire(42, 9)], 42);
    expect((await h.store.messageReacts(1, 42))?.playedRev).toBe(4);
    await h.store.markReactionPlayed(1, 42, 6);
    await h.append(1, [wire(42, 2)], 42);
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

  it('messageReacts returns playedRev alongside the set, untouched by a newer set', async () => {
    const h = await setup();
    await h.append(1, [wire(42, 3)], 42);
    await h.applySets([{ convId: 1, serverId: 42, rev: 5, rows: heart(1) }]);
    await h.applySets([{ convId: 1, serverId: 42, rev: 6, rows: heart(2) }]);
    await h.store.markReactionPlayed(1, 42, 5);
    expect(await h.store.messageReacts(1, 42)).toEqual({ rows: [{ userId: '', reactKey: 'heart', count: 2 }], reactionRev: 6, playedRev: 5 });
  });

  it('rejects an invalid played revision', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42)], 42);
    await expect(h.store.markReactionPlayed(1, 42, -1)).rejects.toThrow();
    await expect(h.store.markReactionPlayed(1, 42, 1.5)).rejects.toThrow();
  });

  // ---- applyReactState (plan P5): one rule for an ACK, a pull and a snapshot ----

  const pulled = (msg: number, rev: number, counts: Record<string, number>, mine: string[] = [], who?: PulledMsg['who']): PulledMsg => ({ msg, rev, counts, mine, ...(who && { who }) });
  const other = (seq: number) => msg(1, seq);
  const mineMsg = (seq: number): StoredMessage => ({ ...msg(1, seq), sender: 'bob' });
  const at = (iso: string) => ({ reacted_at: iso });

  it('applyReactState replaces counts and mine when rev is newer', async () => {
    const h = await setup();
    await h.append(1, [other(42)], 42);
    expect(await h.store.applyReactState(1, [pulled(42, 3, { heart: 2, laugh: 1 }, ['heart'])])).toEqual([{ conv: 1, serverId: 42, rev: 3, added: ['heart', 'laugh'] }]);
    expect(await h.store.messageReacts(1, 42)).toEqual({
      rows: [{ userId: '', reactKey: 'heart', count: 2 }, { userId: '', reactKey: 'laugh', count: 1 }, { userId: 'bob', reactKey: 'heart', count: 1 }].sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : a.reactKey < b.reactKey ? -1 : 1)),
      reactionRev: 3,
      playedRev: 0,
    });
    await h.store.applyReactState(1, [pulled(42, 5, { heart: 1 }, [])]);
    const after = await h.store.messageReacts(1, 42);
    expect(after?.rows).toEqual([{ userId: '', reactKey: 'heart', count: 1 }]);
    expect(after?.reactionRev).toBe(5);
    await h.reopen();
    expect((await h.store.messageReacts(1, 42))?.reactionRev).toBe(5);
  });

  it('applyReactState skips when rev is not newer than the local one', async () => {
    const h = await setup();
    await h.append(1, [other(42)], 42);
    await h.store.applyReactState(1, [pulled(42, 5, { heart: 3 })]);
    expect(await h.store.applyReactState(1, [pulled(42, 5, { heart: 9 })])).toEqual([]);
    expect(await h.store.applyReactState(1, [pulled(42, 4, { laugh: 1 })])).toEqual([]);
    expect(await h.store.messageReacts(1, 42)).toEqual({ rows: [{ userId: '', reactKey: 'heart', count: 3 }], reactionRev: 5, playedRev: 0 });
  });

  it('applyReactState skips unknown messages and applies the rest of the call', async () => {
    const h = await setup();
    await h.append(1, [other(42), other(44)], 44);
    const applied = await h.store.applyReactState(1, [pulled(42, 2, { heart: 1 }), pulled(43, 2, { heart: 1 }), pulled(44, 7, { fire: 4 })]);
    expect(applied.map((a) => a.serverId)).toEqual([42, 44]);
    expect(await h.store.messageReacts(1, 43)).toBeNull();
    expect((await h.store.messageReacts(1, 44))?.reactionRev).toBe(7);
  });

  it('who rows only on my messages, and a snapshot replaces the who list', async () => {
    const h = await setup();
    await h.append(1, [other(42), mineMsg(43)], 43);
    const who = [{ user: 'alice', emoji: 'heart', ...at('2026-12-01T10:00:00Z') }, { user: 'bob', emoji: 'heart', ...at('2026-12-01T10:01:00Z') }];
    await h.store.applyReactState(1, [pulled(42, 1, { heart: 2 }, ['heart'], who), pulled(43, 1, { heart: 2 }, ['heart'], who)]);
    expect((await h.store.messageReacts(1, 42))?.rows).toEqual([{ userId: '', reactKey: 'heart', count: 2 }, { userId: 'bob', reactKey: 'heart', count: 1 }]);
    expect((await h.store.messageReacts(1, 43))?.rows).toEqual([
      { userId: '', reactKey: 'heart', count: 2 }, { userId: 'alice', reactKey: 'heart', count: 1 }, { userId: 'bob', reactKey: 'heart', count: 1 },
    ]);
    // A snapshot at the same rev brings the full who list again: it replaces the stored one (carol is new, alice is gone).
    const next = [{ user: 'carol', emoji: 'heart', ...at('2026-12-01T11:00:00Z') }, { user: 'bob', emoji: 'heart', ...at('2026-12-01T10:01:00Z') }];
    await h.store.applyReactState(1, [pulled(43, 1, { heart: 2 }, ['heart'], next)], { snapshot: true });
    expect((await h.store.messageReacts(1, 43))?.rows.map((r) => r.userId)).toEqual(['', 'bob', 'carol']);
    // Without the snapshot flag the same answer is "not newer": nothing changes.
    await h.store.applyReactState(1, [pulled(43, 1, { heart: 2 }, ['heart'], who)]);
    expect((await h.store.messageReacts(1, 43))?.rows.map((r) => r.userId)).toEqual(['', 'bob', 'carol']);
  });

  it('sets last_react_sync_at in the same transaction: a state that cannot be written leaves both unchanged', async () => {
    const h = await setup();
    await h.append(1, [other(42), other(43)], 43);
    await expect(h.store.applyReactState(1, [pulled(42, 2, { heart: 1 }), pulled(43, 2, { heart: -1 })], { syncedAt: 1_700_000_000_000 })).rejects.toThrow();
    expect((await h.store.messageReacts(1, 42))?.reactionRev).toBe(0);
    expect(await h.store.dueReactChats(1_800_000_000_000, 10)).toEqual([{ conv: 1, lastReactSyncAt: null }]);
    await h.store.applyReactState(1, [pulled(42, 2, { heart: 1 })], { syncedAt: 1_700_000_000_000 });
    expect(await h.store.dueReactChats(1_800_000_000_000, 10)).toEqual([{ conv: 1, lastReactSyncAt: 1_700_000_000_000 }]);
    await h.reopen();
    expect(await h.store.dueReactChats(1_800_000_000_000, 10)).toEqual([{ conv: 1, lastReactSyncAt: 1_700_000_000_000 }]);
  });

  it('returns added emojis: a count that went up, nothing for a clear or a rev already played', async () => {
    const h = await setup();
    await h.append(1, [other(42), wire(44, 6)], 44);
    await h.store.applyReactState(1, [pulled(42, 1, { '👍': 2 })]);
    expect(await h.store.applyReactState(1, [pulled(42, 2, { '👍': 3 })])).toEqual([{ conv: 1, serverId: 42, rev: 2, added: ['👍'] }]);
    expect(await h.store.applyReactState(1, [pulled(42, 3, { '👍': 3, '😂': 1 })])).toMatchObject([{ added: ['😂'] }]);
    expect(await h.store.applyReactState(1, [pulled(42, 4, {})])).toEqual([{ conv: 1, serverId: 42, rev: 4, added: [] }]);
    expect(await h.store.applyReactState(1, [pulled(42, 5, { '👍': 1 })])).toEqual([{ conv: 1, serverId: 42, rev: 5, added: ['👍'] }]);
    // Message 44 arrived with its reactions at rev 6 (played baseline): a state at rev 6 or below is not newer, rev 7 may play.
    expect(await h.store.applyReactState(1, [pulled(44, 7, { '👍': 1 })])).toEqual([{ conv: 1, serverId: 44, rev: 7, added: ['👍'] }]);
    await h.store.markReactionPlayed(1, 42, 9);
    expect(await h.store.applyReactState(1, [pulled(42, 8, { '👍': 5 })])).toEqual([{ conv: 1, serverId: 42, rev: 8, added: [] }]);
  });

  it('markReactStale: badge only counts my messages with a reaction by someone else; applyReactState clears react_stale', async () => {
    const h = await setup();
    await h.append(1, [other(42), mineMsg(43), mineMsg(44)], 44);
    await h.store.applyReactState(1, [pulled(43, 1, { heart: 1 }), pulled(44, 1, { heart: 1 })]);
    await h.store.markReactStale(1, [{ serverId: 42, badge: true }, { serverId: 43, badge: true }, { serverId: 44, badge: false }, { serverId: 99, badge: true }]);
    expect(await h.store.reactBadge(1)).toBe(1);
    expect(await h.store.staleReacts(1)).toEqual([{ serverId: 42, rev: 0 }, { serverId: 43, rev: 1 }, { serverId: 44, rev: 1 }]);
    // A plain stale mark never lowers the badge.
    await h.store.markReactStale(1, [{ serverId: 43, badge: false }]);
    expect(await h.store.reactBadge(1)).toBe(1);
    await h.store.applyReactState(1, [pulled(43, 2, { heart: 2 })]);
    expect(await h.store.reactBadge(1)).toBe(0);
    expect((await h.store.staleReacts(1)).map((r) => r.serverId)).toEqual([42, 44]);
    // A message the answer did not return (already current) is cleared by `checked`.
    await h.store.applyReactState(1, [], { checked: [42, 44] });
    expect(await h.store.staleReacts(1)).toEqual([]);
  });

  it('knownRevs answers the stored rev of the messages this device holds', async () => {
    const h = await setup();
    await h.append(1, [other(42), other(43)], 43);
    await h.store.applyReactState(1, [pulled(43, 6, { heart: 1 })]);
    expect((await h.store.knownRevs(1, [42, 43, 99])).sort((a, b) => a.msg - b.msg)).toEqual([{ msg: 42, rev: 0 }, { msg: 43, rev: 6 }]);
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
    await h.store.applyReactState(2, [], { syncedAt: now - 3 * DAY });
    await h.store.applyReactState(3, [], { syncedAt: now - DAY - 1 });
    await h.store.applyReactState(4, [], { syncedAt: now - 2 * DAY });
    await h.store.applyReactState(5, [], { syncedAt: now - DAY + 1_000 });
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

  it('a downloaded still is recorded only for the stored rev', async () => {
    const h = await setup();
    await h.store.upsertReacts([react('r1', { rev: 2, staticPath: null, ownerId: 'bob' })]);
    expect(await h.store.setReactStill('key-r1', 1, 'media/old')).toBe(false);
    expect(await h.store.setReactStill('key-missing', 2, 'media/x')).toBe(false);
    expect(await h.store.setReactStill('key-r1', 2, 'media/new')).toBe(true);
    await h.reopen();
    expect((await h.store.reacts())[0]?.staticPath).toBe('media/new');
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
