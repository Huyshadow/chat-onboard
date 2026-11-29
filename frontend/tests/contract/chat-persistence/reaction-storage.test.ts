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
import type { ConversationRecord, ReactRecord, ReactSet, StoredMessage } from '../../../src/shared/domain/chat-domain';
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
  let db: ChatDatabase = openChatDatabase({ file, key, log });
  const store: ReactionCache = {
    messageReacts: async (c, s) => db.reactions.messageReacts(c, s),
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
    async applySets(sets) {
      db.applyUpdates({ messages: [], syncedIds: new Map(), pts: 1, reactSets: sets });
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
  const store: ReactionCache = {
    messageReacts: (c, s) => current.messageReacts(c, s),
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
    upsertReacts: (rows) => reaction().upsertReacts(rows),
    reacts: () => reaction().reacts(),
    markReactionPlayed: (c, s, rev) => reaction().markReactionPlayed(c, s, rev),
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

  const heart = (count: number) => [{ userId: 'tom', reactKey: 'heart', count }];

  it('a stored message starts with no reactions; its set and rev come from applyUpdates and survive reopen and the message arriving again', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 42)], 42);
    expect(await h.store.messageReacts(1, 42)).toEqual({ rows: [], reactionRev: 0, playedRev: 0 });
    await h.applySets([{ convId: 1, serverId: 42, rev: 4, rows: [{ userId: 'tom', reactKey: 'heart', count: 7 }, { userId: 'huy', reactKey: 'heart', count: 1 }, { userId: 'tom', reactKey: 'laugh', count: 1 }] }]);
    await h.append(1, [msg(1, 42)], 42);
    await h.reopen();
    expect(await h.store.messageReacts(1, 42)).toEqual({
      rows: [{ userId: 'huy', reactKey: 'heart', count: 1 }, { userId: 'tom', reactKey: 'heart', count: 7 }, { userId: 'tom', reactKey: 'laugh', count: 1 }],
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
    expect(await h.store.messageReacts(1, 42)).toEqual({ rows: heart(2), reactionRev: 6, playedRev: 5 });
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
