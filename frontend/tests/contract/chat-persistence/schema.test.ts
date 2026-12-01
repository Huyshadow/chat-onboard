import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import {
  CHAT_DB_VERSION,
  chatDbName,
  committed,
  done,
  upgradeChatDb,
} from '../../../src/chat/adapters/storage/indexeddb-schema';
import { createBlobSourceRegistry } from '../../../src/chat/adapters/storage/blob-source-registry';
import { openIndexedDbStore } from '../../../src/chat/adapters/storage/indexeddb-store';
import { createLogger } from '../../../src/platform/logger';

// Literal shipped v1 layout and rows: independent of the current upgrade implementation.
// Post-rename shaped. Any version below the current one is wiped, never migrated.
async function v1Profile(factory: IDBFactory, name: string): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open(name, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('messages', { keyPath: ['convId', 'serverId'] });
      req.result.createObjectStore('convs', { keyPath: 'convId' });
      req.result.createObjectStore('outbox', { keyPath: 'clientMsgId' });
      req.result.createObjectStore('meta', { keyPath: 'k' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = db.transaction(['messages', 'convs', 'outbox', 'meta'], 'readwrite');
  tx.objectStore('messages').put({ convId: 1, serverId: 1, serverMsgId: 's1', sender: 'alice', body: 'history', ts: 100 });
  tx.objectStore('convs').put({ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 });
  tx.objectStore('outbox').put({ clientMsgId: 'c2', convId: 1, body: 'queued', ts: 101, state: 'pending', position: 0 });
  tx.objectStore('meta').put({ k: 'lastClientId', v: 42 });
  tx.objectStore('meta').put({ k: 'recentRequests', v: [['r1', 'c2']] });
  await committed(tx);
  db.close();
}

// Literal shipped v3 layout (v1 stores + v2 + v3 stores) and a message whose reactions are already stored.
// Post-rename shaped. Any version below the current one is wiped, never migrated.
async function v3Profile(factory: IDBFactory, name: string): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open(name, 3);
    req.onupgradeneeded = () => {
      for (const [store, keyPath] of [
        ['messages', ['convId', 'serverId']], ['convs', 'convId'], ['outbox', 'clientMsgId'], ['meta', 'k'],
        ['conversations', 'convId'], ['reacts', 'reactId'],
        ['messageReacts', ['convId', 'seq', 'userId', 'reactKey']], ['members', ['convId', 'userId']],
      ] as const) req.result.createObjectStore(store, { keyPath: keyPath as string | string[] });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = db.transaction(['messages', 'convs', 'messageReacts'], 'readwrite');
  tx.objectStore('messages').put({ convId: 1, serverId: 1, serverMsgId: 's1', sender: 'alice', body: 'history', ts: 100, reactionRev: 4 });
  tx.objectStore('messages').put({ convId: 1, serverId: 2, serverMsgId: 's2', sender: 'alice', body: 'plain', ts: 101 });
  tx.objectStore('convs').put({ convId: 1, cursor: 2, lastSeq: 2, readSeq: 0 });
  tx.objectStore('messageReacts').put({ convId: 1, seq: 1, userId: 'tom', reactKey: 'heart', count: 2, rev: 4 });
  await committed(tx);
  db.close();
}

function openDb(factory: IDBFactory, name = 'x'): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, CHAT_DB_VERSION);
    req.onupgradeneeded = (e) => upgradeChatDb(req.result, e.oldVersion);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

describe('chat IndexedDB schema', () => {
  it('names the database after the user and device', () => {
    expect(chatDbName('alice', 'web-1')).toBe('chat-alice-web-1');
  });

  it('creates the eleven stores with their key paths', async () => {
    const db = await openDb(new IDBFactory());
    expect(CHAT_DB_VERSION).toBe(5);
    expect([...db.objectStoreNames].sort()).toEqual(['accountStore', 'convReceipts', 'convState', 'conversations', 'convs', 'members', 'messageReacts', 'messages', 'meta', 'outbox', 'reacts']);
    const tx = db.transaction(['messages', 'convs', 'outbox', 'meta', 'conversations', 'reacts', 'messageReacts', 'members', 'accountStore', 'convState', 'convReceipts']);
    expect(tx.objectStore('messageReacts').keyPath).toEqual(['convId', 'seq', 'userId', 'reactKey']);
    expect(tx.objectStore('members').keyPath).toEqual(['convId', 'userId']);
    expect(tx.objectStore('conversations').keyPath).toBe('convId');
    expect(tx.objectStore('reacts').keyPath).toBe('reactId');
    expect(tx.objectStore('messages').keyPath).toEqual(['convId', 'serverId']);
    expect(tx.objectStore('convs').keyPath).toBe('convId');
    expect(tx.objectStore('outbox').keyPath).toBe('clientMsgId');
    expect(tx.objectStore('meta').keyPath).toBe('k');
    expect(tx.objectStore('accountStore').keyPath).toBe('userId');
    expect(tx.objectStore('convState').keyPath).toBe('convId');
    expect(tx.objectStore('convReceipts').keyPath).toEqual(['convId', 'userId']);
    db.close();
  });

  it('orders messages numerically by serverId within a conversation', async () => {
    const db = await openDb(new IDBFactory());
    const tx = db.transaction('messages', 'readwrite');
    for (const serverId of [10, 2, 100]) tx.objectStore('messages').put({ convId: 1, serverId });
    await committed(tx);
    const rows = await done(db.transaction('messages').objectStore('messages').getAll());
    expect(rows.map((r: { serverId: number }) => r.serverId)).toEqual([2, 10, 100]);
    db.close();
  });

  it('rejects committed() when the transaction is aborted', async () => {
    const db = await openDb(new IDBFactory());
    const tx = db.transaction('messages', 'readwrite');
    const result = committed(tx);
    tx.abort();
    await expect(result).rejects.toBeDefined();
    db.close();
  });

  it.each([['v1', v1Profile, 1], ['v3', v3Profile, 3]] as const)('wipes a real %s profile: every store is recreated empty at the current version', async (_name, make, version) => {
    const factory = new IDBFactory();
    await make(factory, 'chat-old');
    // The old data really is there before the open.
    const old = await new Promise<IDBDatabase>((resolve, reject) => { const r = factory.open('chat-old'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    expect(old.version).toBe(version);
    expect(await done(old.transaction('messages').objectStore('messages').count())).toBeGreaterThan(0);
    old.close();
    for (let i = 0; i < 2; i++) {
      const store = await openIndexedDbStore({ idb: factory, keyRange: IDBKeyRange, dbName: 'chat-old', sources: createBlobSourceRegistry(), log: createLogger([]) });
      try {
        const loaded = await store.load();
        expect([...loaded.convs]).toEqual([]);
        expect([...loaded.outbox.values()]).toEqual([]);
        expect(loaded.ids).toEqual({ last: 0, recent: new Map() });
        expect((await store.readHistory(1, { limit: 10 })).messages).toEqual([]);
        expect(await store.loadPts()).toBe(0);
        expect(await store.members(1)).toEqual([]);
      } finally {
        store.close();
      }
    }
    const db = await openDb(factory, 'chat-old');
    expect(db.version).toBe(CHAT_DB_VERSION);
    for (const name of ['messages', 'convs', 'outbox', 'meta', 'messageReacts', 'convState', 'convReceipts', 'accountStore']) {
      expect(await done(db.transaction(name).objectStore(name).count()), name).toBe(0);
    }
    db.close();
  });

  it('keeps a current profile as it is on reopen: nothing is wiped', async () => {
    const factory = new IDBFactory();
    const deps = { idb: factory, keyRange: IDBKeyRange, dbName: 'chat-keep', sources: createBlobSourceRegistry(), log: createLogger([]) };
    const first = await openIndexedDbStore(deps);
    await first.applyUpdates({ messages: [{ convId: 1, serverId: 1, serverMsgId: 's1', sender: 'alice', body: 'kept', ts: 1 }], syncedIds: new Map([[1, 1]]), pts: 4 });
    first.close();
    const again = await openIndexedDbStore(deps);
    try {
      expect(await again.loadPts()).toBe(4);
      expect([...(await again.loadSyncedIds())]).toEqual([[1, 1]]);
    } finally { again.close(); }
  });
});
