// The reaction storage port (schema v6 / v4): the same cases run against SQLite and IndexedDB.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { RunnerTestSuite } from 'vitest';
import { recordCheck } from '../../helpers/reaction/report';
import type { ReactionStorage } from '../../../src/chat/application/reaction-storage';
import { createBlobSourceRegistry } from '../../../src/chat/adapters/storage/blob-source-registry';
import { openChatPersistence } from '../../../src/chat/adapters/storage/dal-store';
import { openIndexedDbStore, type IndexedDbStore } from '../../../src/chat/adapters/storage/indexeddb-store';
import { openChatDatabase, type ChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { createLogger } from '../../../src/platform/logger';
import type { ConversationRecord, ReactChange, ReactRecord, StoredMessage } from '../../../src/shared/domain/chat-domain';
import { openDalLink, type DalLink } from '../../helpers/dal-link';
import { batch, msg } from './cases';

interface Harness {
  store: ReactionStorage;
  /** Stores messages and the conv's cursor through the existing append path. */
  append(convId: number, messages: StoredMessage[], cursor: number): Promise<void>;
  /** Saves the conv's cursor state through the existing save path. */
  save(convId: number, cursor: number): Promise<void>;
  reopen(): Promise<void>;
  dispose(): Promise<void>;
}

const log = createLogger([]);

function sqlite(): Harness & { file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'chat-reactions-'));
  const file = join(dir, 'chat.db');
  const key = randomBytes(32);
  let db: ChatDatabase = openChatDatabase({ file, key, log });
  const store: ReactionStorage = {
    eventCursor: async (c) => db.reactions.eventCursor(c),
    advanceEventCursor: async (c, n) => db.reactions.advanceEventCursor(c, n),
    messageReacts: async (c, s) => db.reactions.messageReacts(c, s),
    applyReactChanges: async (c, changes, cursor) => db.reactions.applyReactChanges(c, changes, cursor),
    applyReactSnapshots: async (c, snaps) => db.reactions.applyReactSnapshots(c, snaps),
    upsertMembers: async (c, rows) => db.reactions.upsertMembers(c, rows),
    members: async (c) => db.reactions.members(c),
    upsertConversations: async (rows) => db.reactions.upsertConversations(rows),
    conversations: async () => db.reactions.conversations(),
    upsertReacts: async (rows) => db.reactions.upsertReacts(rows),
    reacts: async () => db.reactions.reacts(),
    markReactionPlayed: async (c, s, rev) => db.reactions.markReactionPlayed(c, s, rev),
  };
  return {
    file,
    store,
    async append(convId, messages, cursor) {
      db.appendPage({ convId, messages, meta: { convId, cursor, lastSeq: Math.max(cursor, ...messages.map((m) => m.serverId)), readSeq: 0 } });
    },
    async save(convId, cursor) {
      db.saveState({ convs: [{ convId, cursor, lastSeq: cursor, readSeq: 0 }], outbox: [], lastClientId: 0, recentRequests: [] });
    },
    async reopen() {
      db.close();
      db = openChatDatabase({ file, key, log });
    },
    async dispose() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function indexeddb(): Promise<Harness> {
  const idb = new IDBFactory();
  const open = () => openIndexedDbStore({ idb, keyRange: IDBKeyRange, dbName: 'chat-reactions', sources: createBlobSourceRegistry(), log });
  let current: IndexedDbStore = await open();
  const store: ReactionStorage = {
    eventCursor: (c) => current.eventCursor(c),
    advanceEventCursor: (c, n) => current.advanceEventCursor(c, n),
    messageReacts: (c, s) => current.messageReacts(c, s),
    applyReactChanges: (c, changes, cursor) => current.applyReactChanges(c, changes, cursor),
    applyReactSnapshots: (c, snaps) => current.applyReactSnapshots(c, snaps),
    upsertMembers: (c, rows) => current.upsertMembers(c, rows),
    members: (c) => current.members(c),
    upsertConversations: (rows) => current.upsertConversations(rows),
    conversations: () => current.conversations(),
    upsertReacts: (rows) => current.upsertReacts(rows),
    reacts: () => current.reacts(),
    markReactionPlayed: (c, s, rev) => current.markReactionPlayed(c, s, rev),
  };
  return {
    store,
    async append(convId, messages, cursor) {
      expect((await current.append(batch(convId, messages, cursor))).ok).toBe(true);
    },
    async save(convId, cursor) {
      const snapshot = await current.load();
      snapshot.convs.set(convId, { cursor, lastSeq: cursor, readSeq: 0, above: new Set() });
      expect(await current.save(snapshot)).toEqual({ ok: true });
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
  const reaction = (): ReactionStorage => {
    expect(isReactionStorage(current)).toBe(true);
    return current as unknown as ReactionStorage;
  };
  const store: ReactionStorage = {
    eventCursor: (c) => reaction().eventCursor(c),
    advanceEventCursor: (c, n) => reaction().advanceEventCursor(c, n),
    messageReacts: (c, s) => reaction().messageReacts(c, s),
    applyReactChanges: (c, changes, cursor) => reaction().applyReactChanges(c, changes, cursor),
    applyReactSnapshots: (c, snaps) => reaction().applyReactSnapshots(c, snaps),
    upsertMembers: (c, rows) => reaction().upsertMembers(c, rows),
    members: (c) => reaction().members(c),
    upsertConversations: (rows) => reaction().upsertConversations(rows),
    conversations: () => reaction().conversations(),
    upsertReacts: (rows) => reaction().upsertReacts(rows),
    reacts: () => reaction().reacts(),
    markReactionPlayed: (c, s, rev) => reaction().markReactionPlayed(c, s, rev),
  };
  return {
    store,
    async append(convId, messages, cursor) {
      expect((await current.append(batch(convId, messages, cursor))).ok).toBe(true);
    },
    async save(convId, cursor) {
      const snapshot = await current.load();
      snapshot.convs.set(convId, { cursor, lastSeq: cursor, readSeq: 0, above: new Set() });
      expect(await current.save(snapshot)).toEqual({ ok: true });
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

function isReactionStorage(x: object): boolean {
  return 'messageReacts' in x && 'applyReactChanges' in x && 'eventCursor' in x && 'advanceEventCursor' in x && 'conversations' in x && 'reacts' in x && 'markReactionPlayed' in x;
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
  reactId,
  reactKey: `key-${reactId}`,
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

  it('the event cursor only moves forward and survives reopen', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 1)], 1);
    expect(await h.store.eventCursor(1)).toBe(0);
    expect(await h.store.advanceEventCursor(1, 5)).toBe(5);
    expect(await h.store.advanceEventCursor(1, 3)).toBe(5);
    await h.reopen();
    expect(await h.store.eventCursor(1)).toBe(5);
  });

  it('advancing the event cursor of an unknown conversation stores nothing', async () => {
    const h = await setup();
    expect(await h.store.advanceEventCursor(7, 4)).toBe(0);
    expect(await h.store.eventCursor(7)).toBe(0);
  });

  it('the event cursor survives later appends and saves of the message cursor', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 1)], 1);
    await h.store.advanceEventCursor(1, 6);
    await h.append(1, [msg(1, 2)], 2);
    await h.save(1, 2);
    await h.reopen();
    expect(await h.store.eventCursor(1)).toBe(6);
  });

  const add = (seq: number, userId: string, reactKey: string, count: number, rev: number): ReactChange => ({ kind: 'set', seq, userId, reactKey, count, rev });
  const clear = (seq: number, userId: string, rev: number): ReactChange => ({ kind: 'clear', seq, userId, rev });
  const counts = async (h: Harness, seq: number) => (await h.store.messageReacts(1, seq))?.rows.map((r) => `${r.userId} ${r.reactKey} ${r.count}`);

  it('stores each member\'s count per react, and the counts survive reopen and the message arriving again', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42)], 42);
    expect(await h.store.messageReacts(1, 42)).toEqual({ rows: [], reactionRev: 0, baseRev: 0, playedRev: 0 });
    await h.store.applyReactChanges(1, [add(42, 'tom', 'heart', 2, 1), add(42, 'tom', 'laugh', 1, 2), add(42, 'huy', 'heart', 1, 3)], 0);
    await h.store.applyReactChanges(1, [add(42, 'tom', 'heart', 7, 4)], 0);
    await h.append(1, [msg(1, 42)], 42);
    await h.reopen();
    expect(await h.store.messageReacts(1, 42)).toEqual({
      rows: [
        { userId: 'huy', reactKey: 'heart', count: 1, rev: 3 },
        { userId: 'tom', reactKey: 'heart', count: 7, rev: 4 },
        { userId: 'tom', reactKey: 'laugh', count: 1, rev: 2 },
      ],
      reactionRev: 4,
      baseRev: 0,
      playedRev: 0,
    });
  });

  it('compares revisions per row: another member\'s older change arriving after my newer ACK still lands', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42)], 42);
    await h.store.applyReactChanges(1, [add(42, 'tom', 'heart', 7, 9)], 0);
    await h.store.applyReactChanges(1, [add(42, 'huy', 'heart', 1, 8)], 0);
    expect(await counts(h, 42)).toEqual(['huy heart 1', 'tom heart 7']);
    expect((await h.store.messageReacts(1, 42))?.reactionRev).toBe(9);
  });

  it('an older or equal revision for the same row is ignored', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42)], 42);
    await h.store.applyReactChanges(1, [add(42, 'tom', 'heart', 7, 9), add(42, 'tom', 'heart', 5, 8), add(42, 'tom', 'heart', 6, 9)], 0);
    expect(await counts(h, 42)).toEqual(['tom heart 7']);
  });

  it('a clear removes only that member\'s reacts, and an older add arriving after it does not come back', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42)], 42);
    await h.store.applyReactChanges(1, [add(42, 'tom', 'heart', 2, 1), add(42, 'huy', 'heart', 1, 2), clear(42, 'tom', 5)], 0);
    expect(await counts(h, 42)).toEqual(['huy heart 1']);
    await h.store.applyReactChanges(1, [add(42, 'tom', 'laugh', 1, 4)], 0);
    expect(await counts(h, 42)).toEqual(['huy heart 1']);
    await h.store.applyReactChanges(1, [add(42, 'tom', 'laugh', 1, 6)], 0);
    await h.reopen();
    expect(await counts(h, 42)).toEqual(['huy heart 1', 'tom laugh 1']);
  });

  it('a clear keeps that member\'s rows that are newer than it', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42)], 42);
    await h.store.applyReactChanges(1, [add(42, 'tom', 'heart', 2, 1), add(42, 'tom', 'laugh', 1, 6), clear(42, 'tom', 5)], 0);
    expect(await counts(h, 42)).toEqual(['tom laugh 1']);
  });

  it('changes to a message that is not stored are skipped, and the cursor moves only when asked', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42)], 42);
    expect(await h.store.applyReactChanges(1, [add(9, 'tom', 'heart', 1, 1)], 120)).toBe(120);
    expect(await h.store.messageReacts(1, 9)).toBeNull();
    expect(await h.store.applyReactChanges(1, [add(42, 'tom', 'heart', 1, 2)], 0)).toBe(120);
    expect(await h.store.applyReactChanges(1, [], 100)).toBe(120); // the cursor never moves back
    await h.reopen();
    expect(await h.store.eventCursor(1)).toBe(120);
  });

  it('a history set replaces older rows, keeps newer ones, and later changes at or below it are ignored', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42), msg(1, 43)], 43);
    await h.store.applyReactChanges(1, [add(42, 'tom', 'heart', 1, 3), add(42, 'huy', 'wow', 1, 12)], 0);
    await h.store.applyReactSnapshots(1, [
      { seq: 42, rev: 10, rows: [{ userId: 'tom', reactKey: 'heart', count: 4 }, { userId: 'an', reactKey: 'laugh', count: 2 }] },
      { seq: 99, rev: 10, rows: [{ userId: 'tom', reactKey: 'heart', count: 4 }] },
    ]);
    expect(await h.store.messageReacts(1, 42)).toEqual({
      rows: [
        { userId: 'an', reactKey: 'laugh', count: 2, rev: 10 },
        { userId: 'huy', reactKey: 'wow', count: 1, rev: 12 },
        { userId: 'tom', reactKey: 'heart', count: 4, rev: 10 },
      ],
      reactionRev: 12,
      baseRev: 10,
      playedRev: 0,
    });
    await h.store.applyReactChanges(1, [add(42, 'an', 'heart', 1, 9)], 0);
    await h.store.applyReactSnapshots(1, [{ seq: 42, rev: 8, rows: [] }]);
    expect(await counts(h, 42)).toEqual(['an laugh 2', 'huy wow 1', 'tom heart 4']);
    expect(await h.store.messageReacts(1, 99)).toBeNull();
  });

  it('a history set does not bring back a member who cleared after it', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42)], 42);
    await h.store.applyReactChanges(1, [clear(42, 'tom', 11)], 0);
    await h.store.applyReactSnapshots(1, [{ seq: 42, rev: 10, rows: [{ userId: 'tom', reactKey: 'heart', count: 4 }] }]);
    expect(await counts(h, 42)).toEqual([]);
  });

  it('rejects a set with no taps or an empty react key', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42)], 42);
    await expect(h.store.applyReactChanges(1, [add(42, 'tom', 'heart', 0, 1)], 0)).rejects.toThrow();
    await expect(h.store.applyReactChanges(1, [add(42, 'tom', '', 1, 1)], 0)).rejects.toThrow();
  });

  // reaction_played_rev: the revision the receiver has already played. A message's first copy sets it to the
  // reaction revision it arrived with, so reactions that were already there never play.
  const wire = (seq: number, reactionRev: number): StoredMessage => ({ ...msg(1, seq), reactionRev });

  it('first insert sets playedRev to its reactionRev', async () => {
    const h = await setup();
    await h.append(1, [wire(42, 4), msg(1, 43)], 43);
    expect(await h.store.messageReacts(1, 42)).toEqual({ rows: [], reactionRev: 0, baseRev: 0, playedRev: 4 });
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

  it('messageReacts returns playedRev alongside the counts, untouched by reaction changes', async () => {
    const h = await setup();
    await h.append(1, [wire(42, 3)], 42);
    await h.store.applyReactChanges(1, [add(42, 'tom', 'heart', 1, 5)], 0);
    await h.store.applyReactSnapshots(1, [{ seq: 42, rev: 6, rows: [{ userId: 'tom', reactKey: 'heart', count: 2 }] }]);
    await h.store.markReactionPlayed(1, 42, 5);
    expect(await h.store.messageReacts(1, 42)).toEqual({
      rows: [{ userId: 'tom', reactKey: 'heart', count: 2, rev: 6 }],
      reactionRev: 6,
      baseRev: 6,
      playedRev: 5,
    });
  });

  it('rejects an invalid played revision', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42)], 42);
    await expect(h.store.markReactionPlayed(1, 42, -1)).rejects.toThrow();
    await expect(h.store.markReactionPlayed(1, 42, 1.5)).rejects.toThrow();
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

  it('reacts upsert by reactId and round-trip after reopen', async () => {
    const h = await setup();
    await h.store.upsertReacts([react('r2'), react('r1', { animationPath: null })]);
    await h.store.upsertReacts([react('r2', { sha256: 'b'.repeat(64) })]);
    await h.reopen();
    expect(await h.store.reacts()).toEqual([react('r1', { animationPath: null }), react('r2', { sha256: 'b'.repeat(64) })]);
  });
});

describe('reaction storage: sqlite only', () => {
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
