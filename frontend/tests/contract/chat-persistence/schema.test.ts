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
// Post-rename shaped; real pre-v7 DBs are wiped in Task 5.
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
// Post-rename shaped; real pre-v7 DBs are wiped in Task 5.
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
    req.onupgradeneeded = (e) => upgradeChatDb(req.result, e.oldVersion, req.transaction!);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

describe('chat IndexedDB schema', () => {
  it('names the database after the user and device', () => {
    expect(chatDbName('alice', 'web-1')).toBe('chat-alice-web-1');
  });

  it('creates the eight stores with their key paths', async () => {
    const db = await openDb(new IDBFactory());
    expect(CHAT_DB_VERSION).toBe(4);
    expect([...db.objectStoreNames].sort()).toEqual(['conversations', 'convs', 'members', 'messageReacts', 'messages', 'meta', 'outbox', 'reacts']);
    const tx = db.transaction(['messages', 'convs', 'outbox', 'meta', 'conversations', 'reacts', 'messageReacts', 'members']);
    expect(tx.objectStore('messageReacts').keyPath).toEqual(['convId', 'seq', 'userId', 'reactKey']);
    expect(tx.objectStore('members').keyPath).toEqual(['convId', 'userId']);
    expect(tx.objectStore('conversations').keyPath).toBe('convId');
    expect(tx.objectStore('reacts').keyPath).toBe('reactId');
    expect(tx.objectStore('messages').keyPath).toEqual(['convId', 'serverId']);
    expect(tx.objectStore('convs').keyPath).toBe('convId');
    expect(tx.objectStore('outbox').keyPath).toBe('clientMsgId');
    expect(tx.objectStore('meta').keyPath).toBe('k');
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

  it('opens a real v1 profile as v4 with data intact and the new fields at their defaults', async () => {
    const factory = new IDBFactory();
    await v1Profile(factory, 'chat-v1');
    for (let i = 0; i < 2; i++) {
      const store = await openIndexedDbStore({ idb: factory, keyRange: IDBKeyRange, dbName: 'chat-v1', sources: createBlobSourceRegistry(), log: createLogger([]) });
      try {
        const loaded = await store.load();
        expect([...loaded.convs]).toEqual([[1, { cursor: 1, lastSeq: 1, readSeq: 0, above: new Set() }]]);
        expect([...loaded.outbox.values()]).toEqual([{ clientMsgId: 'c2', convId: 1, body: 'queued', ts: 101, state: 'pending' }]);
        expect(loaded.ids).toEqual({ last: 42, recent: new Map([['r1', 'c2']]) });
        expect((await store.readHistory(1, { limit: 10 })).messages.map((m) => [m.serverId, m.body])).toEqual([[1, 'history']]);
        expect(await store.eventCursor(1)).toBe(0);
        expect(await store.conversations()).toEqual([]);
        expect(await store.reacts()).toEqual([]);
        expect(await store.messageReacts(1, 1)).toEqual({ rows: [], reactionRev: 0, baseRev: 0, playedRev: 0 });
        expect(await store.members(1)).toEqual([]);
      } finally {
        store.close();
      }
    }
    const db = await openDb(factory, 'chat-v1');
    expect(db.version).toBe(4);
    db.close();
  });

  it('opens a real v3 profile as v4: reactions already stored count as played', async () => {
    const factory = new IDBFactory();
    await v3Profile(factory, 'chat-v3');
    for (let i = 0; i < 2; i++) {
      const store = await openIndexedDbStore({ idb: factory, keyRange: IDBKeyRange, dbName: 'chat-v3', sources: createBlobSourceRegistry(), log: createLogger([]) });
      try {
        expect(await store.messageReacts(1, 1)).toEqual({ rows: [{ userId: 'tom', reactKey: 'heart', count: 2, rev: 4 }], reactionRev: 4, baseRev: 0, playedRev: 4 });
        expect((await store.messageReacts(1, 2))?.playedRev).toBe(0);
        expect((await store.readHistory(1, { limit: 10 })).messages).toEqual([
          { convId: 1, serverId: 1, serverMsgId: 's1', sender: 'alice', body: 'history', ts: 100 },
          { convId: 1, serverId: 2, serverMsgId: 's2', sender: 'alice', body: 'plain', ts: 101 },
        ]);
      } finally {
        store.close();
      }
    }
    const db = await openDb(factory, 'chat-v3');
    expect(db.version).toBe(4);
    const rows = await done(db.transaction('messages').objectStore('messages').getAll()) as { serverId: number; reactionPlayedRev?: number }[];
    expect(rows.map((r) => [r.serverId, r.reactionPlayedRev])).toEqual([[1, 4], [2, 0]]);
    db.close();
  });
});
