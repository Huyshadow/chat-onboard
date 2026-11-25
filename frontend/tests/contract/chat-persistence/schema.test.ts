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
async function v1Profile(factory: IDBFactory, name: string): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open(name, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('messages', { keyPath: ['convId', 'seq'] });
      req.result.createObjectStore('convs', { keyPath: 'convId' });
      req.result.createObjectStore('outbox', { keyPath: 'clientMsgId' });
      req.result.createObjectStore('meta', { keyPath: 'k' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = db.transaction(['messages', 'convs', 'outbox', 'meta'], 'readwrite');
  tx.objectStore('messages').put({ convId: 1, seq: 1, serverMsgId: 's1', sender: 'alice', body: 'history', ts: 100 });
  tx.objectStore('convs').put({ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 });
  tx.objectStore('outbox').put({ clientMsgId: 'c2', convId: 1, body: 'queued', ts: 101, state: 'pending', position: 0 });
  tx.objectStore('meta').put({ k: 'lastClientId', v: 42 });
  tx.objectStore('meta').put({ k: 'recentRequests', v: [['r1', 'c2']] });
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

  it('creates the ten stores with their key paths, the serverId index and the msgs sync cursor', async () => {
    const db = await openDb(new IDBFactory());
    expect(CHAT_DB_VERSION).toBe(4);
    const names = ['convReceipts', 'conversations', 'convs', 'members', 'messageReacts', 'messages', 'meta', 'outbox', 'reacts', 'syncCursor'];
    expect([...db.objectStoreNames].sort()).toEqual(names);
    const tx = db.transaction(names);
    expect(tx.objectStore('messageReacts').keyPath).toEqual(['convId', 'seq', 'userId', 'reactKey']);
    expect(tx.objectStore('members').keyPath).toEqual(['convId', 'userId']);
    expect(tx.objectStore('conversations').keyPath).toBe('convId');
    expect(tx.objectStore('reacts').keyPath).toBe('reactId');
    expect(tx.objectStore('messages').keyPath).toEqual(['convId', 'seq']);
    expect(tx.objectStore('convs').keyPath).toBe('convId');
    expect(tx.objectStore('outbox').keyPath).toBe('clientMsgId');
    expect(tx.objectStore('meta').keyPath).toBe('k');
    expect(tx.objectStore('convReceipts').keyPath).toEqual(['convId', 'userId']);
    expect(tx.objectStore('syncCursor').keyPath).toBe('stream');
    const serverId = tx.objectStore('messages').index('serverId');
    expect([serverId.keyPath, serverId.unique]).toEqual([['convId', 'serverId'], true]);
    expect(await done(tx.objectStore('syncCursor').getAll())).toEqual([{ stream: 'msgs', lastActionId: 0, verifyList: [] }]);
    db.close();
  });

  it('keeps unsent rows out of the serverId index and refuses a second row with the same serverId', async () => {
    const db = await openDb(new IDBFactory());
    const ok = db.transaction('messages', 'readwrite');
    ok.objectStore('messages').put({ convId: 1, seq: 1 });
    ok.objectStore('messages').put({ convId: 1, seq: 2 });
    ok.objectStore('messages').put({ convId: 1, seq: 3, serverId: 7 });
    await committed(ok);
    const dup = db.transaction('messages', 'readwrite');
    dup.objectStore('messages').put({ convId: 1, seq: 4, serverId: 7 });
    await expect(committed(dup)).rejects.toBeDefined();
    db.close();
  });

  it('orders messages numerically by seq within a conversation', async () => {
    const db = await openDb(new IDBFactory());
    const tx = db.transaction('messages', 'readwrite');
    for (const seq of [10, 2, 100]) tx.objectStore('messages').put({ convId: 1, seq });
    await committed(tx);
    const rows = await done(db.transaction('messages').objectStore('messages').getAll());
    expect(rows.map((r: { seq: number }) => r.seq)).toEqual([2, 10, 100]);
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

  it('wipes a real v1 profile and opens it empty at v4', async () => {
    const factory = new IDBFactory();
    await v1Profile(factory, 'chat-v1');
    for (let i = 0; i < 2; i++) {
      const store = await openIndexedDbStore({ idb: factory, keyRange: IDBKeyRange, dbName: 'chat-v1', sources: createBlobSourceRegistry(), log: createLogger([]) });
      try {
        const loaded = await store.load();
        expect([...loaded.convs]).toEqual([]);
        expect([...loaded.outbox.values()]).toEqual([]);
        expect((await store.readHistory(1, { limit: 10 })).messages).toEqual([]);
        expect(await store.eventCursor(1)).toBe(0);
        expect(await store.conversations()).toEqual([]);
        expect(await store.reacts()).toEqual([]);
        expect(await store.messageReacts(1, 1)).toBeNull();
        expect(await store.members(1)).toEqual([]);
      } finally {
        store.close();
      }
    }
    const db = await openDb(factory, 'chat-v1');
    expect(db.version).toBe(4);
    db.close();
  });
});
