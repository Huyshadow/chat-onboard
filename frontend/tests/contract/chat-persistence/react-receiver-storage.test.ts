// Spec §6.6 receiver state on the message author's device (C0–C6, G13, R8), as the stores keep it: `reaction_other_rev`,
// `reaction_seen_rev` and the conversation's reaction badge are written in the SAME transaction as the set (or the
// react_read) that moved them. The same cases run against SQLite, IndexedDB and the desktop DAL; "I" am bob in all three.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import { createBlobSourceRegistry } from '../../../src/chat/adapters/storage/blob-source-registry';
import { openChatPersistence } from '../../../src/chat/adapters/storage/dal-store';
import { openIndexedDbStore, type IndexedDbStore } from '../../../src/chat/adapters/storage/indexeddb-store';
import { openChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { createLogger } from '../../../src/platform/logger';
import type { ReactSaved, ReactSet, StoredMessage, SyncPage } from '../../../src/shared/domain/chat-domain';
import type { ReactionCache } from '../../../src/chat/application/reaction-cache';
import { openDalLink } from '../../helpers/dal-link';
import { msg } from './cases';

const log = createLogger([]);
const ME = 'bob';

interface Rig {
  apply(page: Partial<SyncPage> & { messages?: StoredMessage[] }): Promise<ReactSaved[]>;
  history(convId: number, messages: StoredMessage[]): Promise<void>;
  cache: ReactionCache;
  /** The conversation's reaction badge as the list shows it. */
  badge(convId: number): Promise<number>;
  dispose(): Promise<void>;
}

const mine = (seq: number): StoredMessage => ({ ...msg(1, seq), sender: ME });
const others = (seq: number): StoredMessage => ({ ...msg(1, seq), sender: 'alice' });
const set = (serverId: number, rev: number, rows: [string, string, number][], convId = 1): ReactSet => ({
  convId, serverId, rev, rows: rows.map(([userId, reactKey, count]) => ({ userId, reactKey, count })),
});

function sqlite(): Rig {
  const dir = mkdtempSync(join(tmpdir(), 'chat-receiver-'));
  const db = openChatDatabase({ file: join(dir, 'chat.db'), key: randomBytes(32), log, account: { userId: ME, deviceId: 'd1' } });
  return {
    async apply(page) { return db.applyUpdates({ messages: [], syncedIds: new Map(), pts: 1, ...page }); },
    async history(convId, messages) { db.saveHistory(convId, messages, 0); },
    cache: { markReactRead: async (c: number, s: number, r: number) => db.markReactRead(c, s, r), unreadReacts: async (c: number) => db.unreadReacts(c), messageReacts: async (c: number, s: number) => db.reactions.messageReacts(c, s) } as unknown as ReactionCache,
    async badge(convId) { return db.conversations().items.find((c) => c.convId === convId)?.reactUnread ?? 0; },
    async dispose() { db.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

async function indexeddb(): Promise<Rig> {
  const store: IndexedDbStore = await openIndexedDbStore({ idb: new IDBFactory(), keyRange: IDBKeyRange, dbName: 'chat-receiver', sources: createBlobSourceRegistry(), log, account: { userId: ME, deviceId: 'd1' } });
  return {
    async apply(page) { return (await store.applyUpdates({ messages: [], syncedIds: new Map(), pts: 1, ...page })) ?? []; },
    async history(convId, messages) { await store.saveHistory(convId, messages, 0); },
    cache: store,
    async badge(convId) { return (await store.reactUnreadCounts()).get(convId) ?? 0; },
    async dispose() { store.close(); },
  };
}

async function dal(): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'chat-receiver-dal-'));
  const link = openDalLink(dir, randomBytes(32));
  const current = await openChatPersistence(link.client, log);
  return {
    async apply(page) { return (await current.applyUpdates({ messages: [], syncedIds: new Map(), pts: 1, ...page })) ?? []; },
    async history(convId, messages) { await current.saveHistory(convId, messages, 0); },
    cache: current as unknown as ReactionCache,
    async badge(convId) { return link.databases.at(-1)!.conversations().items.find((c) => c.convId === convId)?.reactUnread ?? 0; },
    async dispose() { link.close(); },
  };
}

const rigs: Rig[] = [];
afterEach(async () => { await Promise.all(rigs.splice(0).map((r) => r.dispose())); });

describe.each([
  ['sqlite', async () => sqlite()],
  ['indexeddb', indexeddb],
  ['dal', dal],
] as const)('receiver state in the store (%s)', (_name, make) => {
  async function rig(): Promise<Rig> { const r = await make(); rigs.push(r); return r; }
  /** My message 1 stored, so reactions on it are written (F8: a message not stored is skipped). */
  async function withMine(): Promise<Rig> {
    const r = await rig();
    await r.apply({ messages: [mine(1)], syncedIds: new Map([[1, 1]]) });
    return r;
  }

  it('react apply writes other/seen rev and the badge in the same tx: unread, +1, with who added what', async () => {
    const r = await withMine();
    const saved = await r.apply({ reactSets: [set(1, 1, [['alice', 'heart', 1]])] });
    expect(saved).toEqual([{ convId: 1, serverId: 1, rev: 1, unread: true, added: [{ userId: 'alice', reactKey: 'heart', count: 1 }] }]);
    expect(await r.badge(1)).toBe(1);
    expect(await r.cache.unreadReacts(1)).toEqual([{ serverId: 1, rev: 1 }]);
  });

  it('a throw in the page rolls back the rev, the state and the badge together', async () => {
    const r = await withMine();
    const poisoned = set(1, 2, [['alice', 'heart', Number.NaN]]);
    await expect(r.apply({ messages: [mine(2)], syncedIds: new Map([[1, 2]]), reactSets: [set(1, 1, [['alice', 'heart', 1]]), poisoned] })).rejects.toBeDefined();
    expect(await r.badge(1)).toBe(0);
    expect(await r.cache.unreadReacts(1)).toEqual([]);
    expect(await r.cache.messageReacts(1, 1)).toMatchObject({ rows: [], reactionRev: 0 });
  });

  it('C2–C5 ten taps from one member: one unread, badge 1 (not 10)', async () => {
    const r = await withMine();
    for (let rev = 1; rev <= 10; rev++) await r.apply({ reactSets: [set(1, rev, [['alice', 'heart', rev]])] });
    expect(await r.badge(1)).toBe(1);
    expect(await r.cache.unreadReacts(1)).toEqual([{ serverId: 1, rev: 10 }]);
  });

  it('history row seen = rev: nothing is unread and nothing replays', async () => {
    const r = await rig();
    await r.history(1, [{ ...mine(1), reactions: [{ userId: 'alice', reactKey: 'heart', count: 2 }], reactionRev: 4 }]);
    expect(await r.badge(1)).toBe(0);
    expect(await r.cache.unreadReacts(1)).toEqual([]);
    // A later reaction is a new one: C6 → C2.
    expect(await r.apply({ reactSets: [set(1, 5, [['alice', 'heart', 3]])] })).toMatchObject([{ rev: 5, unread: true }]);
    expect(await r.badge(1)).toBe(1);
  });

  it('F8: a set for a message that is not stored is skipped, and history brings it as read', async () => {
    const r = await rig();
    expect(await r.apply({ reactSets: [set(7, 3, [['alice', 'heart', 1]])] })).toEqual([]);
    expect(await r.badge(1)).toBe(0);
    await r.history(1, [{ ...mine(7), reactions: [{ userId: 'alice', reactKey: 'heart', count: 1 }], reactionRev: 3 }]);
    expect(await r.badge(1)).toBe(0);
    expect(await r.cache.unreadReacts(1)).toEqual([]);
  });

  it('react_read from another device clears unread without play, badge −1', async () => {
    const r = await withMine();
    await r.apply({ reactSets: [set(1, 1, [['alice', 'heart', 1]])] });
    expect(await r.badge(1)).toBe(1);
    expect(await r.apply({ reactReads: [{ convId: 1, serverId: 1, rev: 1 }] })).toEqual([{ convId: 1, serverId: 1, rev: 1, read: true, unread: false }]);
    expect(await r.badge(1)).toBe(0);
    expect(await r.cache.unreadReacts(1)).toEqual([]);
    expect((await r.cache.messageReacts(1, 1))?.playedRev ?? 0).toBe(0);
  });

  it('react_read older than seen changes nothing; one older than the newest reaction leaves it unread', async () => {
    const r = await withMine();
    await r.apply({ reactSets: [set(1, 5, [['alice', 'heart', 1]])] });
    await r.apply({ reactReads: [{ convId: 1, serverId: 1, rev: 3 }] });
    expect(await r.badge(1)).toBe(1);
    await r.apply({ reactReads: [{ convId: 1, serverId: 1, rev: 5 }] });
    expect(await r.badge(1)).toBe(0);
    expect(await r.apply({ reactReads: [{ convId: 1, serverId: 1, rev: 2 }] })).toMatchObject([{ read: true, unread: false }]);
    expect(await r.badge(1)).toBe(0);
  });

  it('my READ on this device is written at once and never lowered (never replayed after a retry)', async () => {
    const r = await withMine();
    await r.apply({ reactSets: [set(1, 4, [['alice', 'heart', 1]])] });
    expect(await r.cache.markReactRead(1, 1, 4)).toEqual({ convId: 1, serverId: 1, rev: 4, read: true, unread: false });
    expect(await r.badge(1)).toBe(0);
    expect(await r.cache.markReactRead(1, 1, 2)).toMatchObject({ unread: false });
    expect(await r.cache.markReactRead(1, 99, 2)).toBeNull();
    expect(await r.cache.unreadReacts(1)).toEqual([]);
  });

  it('C6 new reaction after READ → C2, badge +1', async () => {
    const r = await withMine();
    await r.apply({ reactSets: [set(1, 1, [['alice', 'heart', 1]])] });
    await r.cache.markReactRead(1, 1, 1);
    expect(await r.apply({ reactSets: [set(1, 2, [['alice', 'heart', 2]])] })).toMatchObject([{ unread: true }]);
    expect(await r.badge(1)).toBe(1);
  });

  it('C2–C5 reaction removed: unread gone, badge −1', async () => {
    const r = await withMine();
    await r.apply({ reactSets: [set(1, 1, [['alice', 'heart', 1]])] });
    expect(await r.apply({ reactSets: [set(1, 2, [])] })).toEqual([{ convId: 1, serverId: 1, rev: 2, unread: false }]);
    expect(await r.badge(1)).toBe(0);
    expect(await r.cache.unreadReacts(1)).toEqual([]);
  });

  it('OWN REACTION (any of my devices): pill only, no unread and no badge', async () => {
    const r = await withMine();
    expect(await r.apply({ reactSets: [set(1, 1, [[ME, 'heart', 1]])] })).toEqual([{ convId: 1, serverId: 1, rev: 1, unread: false }]);
    expect(await r.badge(1)).toBe(0);
  });

  it('my message only: a reaction on somebody else\'s message tells no state and moves no badge', async () => {
    const r = await rig();
    await r.apply({ messages: [others(1)], syncedIds: new Map([[1, 1]]) });
    expect(await r.apply({ reactSets: [set(1, 1, [['carol', 'heart', 1]])] })).toEqual([{ convId: 1, serverId: 1, rev: 1 }]);
    expect(await r.badge(1)).toBe(0);
  });

  it('the badge counts messages, not reactions: two unread messages → 2, one read → 1', async () => {
    const r = await rig();
    await r.apply({ messages: [mine(1), mine(2)], syncedIds: new Map([[1, 2]]) });
    await r.apply({ reactSets: [set(1, 1, [['alice', 'heart', 1]]), set(2, 1, [['alice', 'like', 1]])] });
    expect(await r.badge(1)).toBe(2);
    await r.cache.markReactRead(1, 2, 1);
    expect(await r.badge(1)).toBe(1);
    expect(await r.cache.unreadReacts(1)).toEqual([{ serverId: 1, rev: 1 }]);
  });
});
