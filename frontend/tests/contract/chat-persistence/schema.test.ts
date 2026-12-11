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

// Literal shipped v5 layout (v1/1): messages keyed by [convId, serverId], a separate outbox and client ids in meta.
async function v5Profile(factory: IDBFactory, name: string): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open(name, 5);
    req.onupgradeneeded = () => {
      for (const [store, keyPath] of [
        ['messages', ['convId', 'serverId']], ['convs', 'convId'], ['outbox', 'clientMsgId'], ['meta', 'k'],
        ['conversations', 'convId'], ['reacts', 'reactId'], ['messageReacts', ['convId', 'seq', 'userId', 'reactKey']],
        ['members', ['convId', 'userId']], ['accountStore', 'userId'], ['convState', 'convId'], ['convReceipts', ['convId', 'userId']],
      ] as const) req.result.createObjectStore(store, { keyPath: keyPath as string | string[] });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = db.transaction(['messages', 'convs', 'outbox', 'meta', 'accountStore', 'convState'], 'readwrite');
  tx.objectStore('messages').put({ convId: 1, serverId: 1, serverMsgId: 's1', sender: 'alice', body: 'history', ts: 100 });
  tx.objectStore('convs').put({ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 });
  tx.objectStore('outbox').put({ clientMsgId: '1764000000001', convId: 1, body: 'queued', ts: 101, state: 'pending', position: 0 });
  tx.objectStore('meta').put({ k: 'lastClientId', v: 1764000000001 });
  tx.objectStore('accountStore').put({ userId: 'bob', deviceId: 'd1', pts: 5, serverOffset: 0 });
  tx.objectStore('convState').put({ convId: 1, syncedId: 1, historyFrom: null });
  await committed(tx);
  db.close();
}

// Literal shipped v7 layout (v1/3): messageReacts is keyed by [convId, seq, userId, reactKey] and carries a rev per row.
// v8 wipes it: a message's reactions are one full set at the message's reactionRev (spec §8.8).
async function v7Profile(factory: IDBFactory, name: string): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open(name, 7);
    req.onupgradeneeded = () => {
      const messages = req.result.createObjectStore('messages', { keyPath: ['sender', 'senderDeviceId', 'clientMsgId'] });
      messages.createIndex('byServer', ['convId', 'serverId'], { unique: true });
      messages.createIndex('unsent', ['status', 'clientMsgId']);
      for (const [store, keyPath] of [
        ['convs', 'convId'], ['meta', 'k'], ['conversations', 'convId'], ['reacts', 'reactId'], ['messageReacts', ['convId', 'seq', 'userId', 'reactKey']],
        ['members', ['convId', 'userId']], ['accountStore', 'userId'], ['convState', 'convId'], ['convReceipts', ['convId', 'userId']],
      ] as const) req.result.createObjectStore(store, { keyPath: keyPath as string | string[] });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = db.transaction(['messages', 'convs', 'messageReacts', 'accountStore', 'convState'], 'readwrite');
  tx.objectStore('messages').put({ convId: 1, serverId: 1, serverMsgId: 's1', sender: 'alice', senderDeviceId: '', clientMsgId: '~1:1', status: 'sent', body: 'history', ts: 100, reactionRev: 4 });
  tx.objectStore('convs').put({ convId: 1, cursor: 1, lastSeq: 1 });
  tx.objectStore('messageReacts').put({ convId: 1, seq: 1, userId: 'tom', reactKey: 'heart', count: 2, rev: 4 });
  tx.objectStore('accountStore').put({ userId: 'bob', deviceId: 'd1', pts: 5, serverOffset: 0 });
  tx.objectStore('convState').put({ convId: 1, syncedId: 1, historyFrom: null });
  await committed(tx);
  db.close();
}

// Literal shipped v8 layout (v1/4): messageReacts is keyed by [convId, serverId, userId, reactKey], but `reacts` is keyed by
// reactId with no owner index. v9 wipes it: the ERD's reacts is keyed by reactKey with an ownerId index ("My reacts").
async function v8Profile(factory: IDBFactory, name: string): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open(name, 8);
    req.onupgradeneeded = () => {
      const messages = req.result.createObjectStore('messages', { keyPath: ['sender', 'senderDeviceId', 'clientMsgId'] });
      messages.createIndex('byServer', ['convId', 'serverId'], { unique: true });
      messages.createIndex('unsent', ['status', 'clientMsgId']);
      for (const [store, keyPath] of [
        ['convs', 'convId'], ['meta', 'k'], ['conversations', 'convId'], ['reacts', 'reactId'], ['messageReacts', ['convId', 'serverId', 'userId', 'reactKey']],
        ['members', ['convId', 'userId']], ['accountStore', 'userId'], ['convState', 'convId'], ['convReceipts', ['convId', 'userId']],
      ] as const) req.result.createObjectStore(store, { keyPath: keyPath as string | string[] });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = db.transaction(['messages', 'convs', 'messageReacts', 'reacts', 'accountStore', 'convState'], 'readwrite');
  tx.objectStore('messages').put({ convId: 1, serverId: 1, serverMsgId: 's1', sender: 'alice', senderDeviceId: '', clientMsgId: '~1:1', status: 'sent', body: 'history', ts: 100, reactionRev: 4 });
  tx.objectStore('convs').put({ convId: 1, cursor: 1, lastSeq: 1 });
  tx.objectStore('messageReacts').put({ convId: 1, serverId: 1, userId: 'tom', reactKey: 'heart', count: 2 });
  tx.objectStore('reacts').put({ reactId: 'r1', reactKey: 'heart', renderer: 'svg', staticPath: 'reacts/heart/1.svg', animationPath: null, sha256: 'a' });
  tx.objectStore('accountStore').put({ userId: 'bob', deviceId: 'd1', pts: 5, serverOffset: 0 });
  tx.objectStore('convState').put({ convId: 1, syncedId: 1, historyFrom: null });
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

  it('creates the thirteen stores with their key paths', async () => {
    const db = await openDb(new IDBFactory());
    expect(CHAT_DB_VERSION).toBe(12);
    expect([...db.objectStoreNames].sort()).toEqual(['accountStore', 'convLastReact', 'convReceipts', 'convState', 'conversations', 'convs', 'members', 'messageReacts', 'messages', 'meta', 'reactUploadBlobs', 'reactUploads', 'reacts']);
    expect(db.transaction('reactUploads').objectStore('reactUploads').keyPath).toBe('uploadId');
    const tx = db.transaction(['messages', 'convs', 'meta', 'conversations', 'reacts', 'messageReacts', 'members', 'accountStore', 'convState', 'convReceipts']);
    expect(tx.objectStore('messageReacts').keyPath).toEqual(['convId', 'serverId']);
    expect(db.transaction('convLastReact').objectStore('convLastReact').keyPath).toBe('convId');
    expect(tx.objectStore('members').keyPath).toEqual(['convId', 'userId']);
    expect(tx.objectStore('conversations').keyPath).toBe('convId');
    expect(tx.objectStore('reacts').keyPath).toBe('reactKey');
    expect(tx.objectStore('reacts').index('ownerId').keyPath).toBe('ownerId');
    // v6 (spec §6.2, Ruling R9): one store for sent and unsent rows, keyed like the SQLite table.
    const messages = tx.objectStore('messages');
    expect(messages.keyPath).toEqual(['sender', 'senderDeviceId', 'clientMsgId']);
    expect([...messages.indexNames].sort()).toEqual(['byReactStale', 'byServer', 'unsent']);
    expect([messages.index('byServer').keyPath, messages.index('byServer').unique]).toEqual([['convId', 'serverId'], true]);
    expect([messages.index('unsent').keyPath, messages.index('unsent').unique]).toEqual([['status', 'clientMsgId'], false]);
    expect(tx.objectStore('convs').keyPath).toBe('convId');
    expect(tx.objectStore('meta').keyPath).toBe('k');
    expect(tx.objectStore('accountStore').keyPath).toBe('userId');
    expect(tx.objectStore('convState').keyPath).toBe('convId');
    expect(tx.objectStore('convReceipts').keyPath).toEqual(['convId', 'userId']);
    db.close();
  });

  it('orders messages numerically by serverId within a conversation; an unsent row (no serverId) is not in that index', async () => {
    const db = await openDb(new IDBFactory());
    const tx = db.transaction('messages', 'readwrite');
    for (const serverId of [10, 2, 100]) tx.objectStore('messages').put({ convId: 1, serverId, sender: 'a', senderDeviceId: '', clientMsgId: `~1:${serverId}`, status: 'sent' });
    tx.objectStore('messages').put({ convId: 1, sender: 'bob', senderDeviceId: 'd1', clientMsgId: '5', status: 'pending' });
    await committed(tx);
    const rows = await done(db.transaction('messages').objectStore('messages').index('byServer').getAll());
    expect(rows.map((r: { serverId: number }) => r.serverId)).toEqual([2, 10, 100]);
    expect(await done(db.transaction('messages').objectStore('messages').count())).toBe(4);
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

  it.each([['v1', v1Profile, 1], ['v3', v3Profile, 3], ['v5', v5Profile, 5], ['v7', v7Profile, 7], ['v8', v8Profile, 8]] as const)('wipes a real %s profile: every store is recreated empty at the current version', async (_name, make, version) => {
    const factory = new IDBFactory();
    await make(factory, 'chat-old');
    // The old data really is there before the open.
    const old = await new Promise<IDBDatabase>((resolve, reject) => { const r = factory.open('chat-old'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    expect(old.version).toBe(version);
    expect(await done(old.transaction('messages').objectStore('messages').count())).toBeGreaterThan(0);
    old.close();
    for (let i = 0; i < 2; i++) {
      const store = await openIndexedDbStore({ idb: factory, keyRange: IDBKeyRange, dbName: 'chat-old', sources: createBlobSourceRegistry(), log: createLogger([]), account: { userId: 'bob', deviceId: 'd1' } });
      try {
        const loaded = await store.load();
        expect([...loaded.convs]).toEqual([]);
        expect([...loaded.outbox.values()]).toEqual([]);
        expect(loaded.ids).toEqual({ last: 0, recent: new Map() });
        expect((await store.readHistory(1, { limit: 10 })).messages).toEqual([]);
        expect(await store.loadUnsent()).toEqual([]);
        expect(await store.maxClientMsgId('d1')).toBe('');
        expect(await store.loadPts()).toBe(0);
        expect(await store.members(1)).toEqual([]);
      } finally {
        store.close();
      }
    }
    const db = await openDb(factory, 'chat-old');
    expect(db.version).toBe(CHAT_DB_VERSION);
    expect([...db.objectStoreNames]).not.toContain('outbox');
    for (const name of ['messages', 'convs', 'meta', 'messageReacts', 'convState', 'convReceipts', 'accountStore']) {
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
