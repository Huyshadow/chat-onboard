import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { CHAT_SESSION_DB, openChatSessionStore } from '../../src/chat/adapters/storage/chat-session-store';
import { done } from '../../src/chat/adapters/storage/indexeddb-schema';

const SERVER = 'localhost:7000';

function makeDeps(idb: IDBFactory = new IDBFactory()) {
  let clock = 1000;
  let ids = 0;
  return { idb, now: () => clock++, newId: () => `id${++ids}` };
}

describe('chat-session store', () => {
  it('S1 resolve creates a record and survives a reopen', async () => {
    const deps = makeDeps();
    const store = await openChatSessionStore(deps);
    const first = await store.resolve('alice', SERVER);
    expect(first).toEqual({
      identity: 'alice@localhost:7000',
      deviceId: 'web-id1',
      dbName: 'chat-alice-web-id1',
      lastActive: 1000,
    });
    store.close();
    const reopened = await openChatSessionStore(deps);
    const again = await reopened.resolve('alice', SERVER);
    expect(again.deviceId).toBe(first.deviceId);
    expect(again.dbName).toBe(first.dbName);
    reopened.close();
  });

  it('S2 a different user gets a different device id and database', async () => {
    const store = await openChatSessionStore(makeDeps());
    const alice = await store.resolve('alice', SERVER);
    const bob = await store.resolve('bob', SERVER);
    expect(bob.deviceId).toBe('web-id2');
    expect(bob.dbName).not.toBe(alice.dbName);
    store.close();
  });

  it('S3 resolving again bumps lastActive', async () => {
    const store = await openChatSessionStore(makeDeps());
    const first = await store.resolve('alice', SERVER);
    const second = await store.resolve('alice', SERVER);
    expect(second.lastActive).toBeGreaterThan(first.lastActive);
    store.close();
  });

  it('S4 forget deletes the record and the identity database', async () => {
    const deps = makeDeps();
    const store = await openChatSessionStore(deps);
    const first = await store.resolve('alice', SERVER);
    expect(first.dbName).toBe('chat-alice-web-id1');

    const open = deps.idb.open(first.dbName, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('rows', { keyPath: 'id' });
    const db = await done(open);
    const tx = db.transaction('rows', 'readwrite');
    tx.objectStore('rows').put({ id: 1 });
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    expect((await deps.idb.databases()).map((d) => d.name)).toContain('chat-alice-web-id1');

    await store.forget('alice', SERVER);

    const next = await store.resolve('alice', SERVER);
    expect(next.deviceId).not.toBe('web-id1');
    expect(['web-id2', 'web-id3']).toContain(next.deviceId);
    expect((await deps.idb.databases()).map((d) => d.name)).not.toContain('chat-alice-web-id1');
    expect((await deps.idb.databases()).map((d) => d.name)).toContain(CHAT_SESSION_DB);
    store.close();
  });

  it('S6 forget reports a blocked delete, and the session record is still removed', async () => {
    const deps = makeDeps();
    const store = await openChatSessionStore(deps);
    const first = await store.resolve('alice', SERVER);

    // Another tab's connection that never closes on versionchange: the delete stays blocked.
    const open = deps.idb.open(first.dbName, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('rows', { keyPath: 'id' });
    const held = await done(open);

    await expect(store.forget('alice', SERVER, { blockedMs: 50 })).rejects.toThrow('chat store delete blocked by another tab');

    const next = await store.resolve('alice', SERVER);
    expect(next.deviceId).not.toBe(first.deviceId);
    held.close();
    store.close();
  });

  it('S7 peek never creates a record', async () => {
    const store = await openChatSessionStore(makeDeps());
    expect(await store.peek('alice', SERVER)).toBeNull();
    const created = await store.resolve('alice', SERVER);
    expect(created.deviceId).toBe('web-id1');
    expect(await store.peek('alice', SERVER)).toEqual(created);
    await store.forget('alice', SERVER);
    expect(await store.peek('alice', SERVER)).toBeNull();
    store.close();
  });

  it('S5 records carry exactly the four documented keys', async () => {
    const store = await openChatSessionStore(makeDeps());
    const record = await store.resolve('alice', SERVER);
    expect(Object.keys(record).sort()).toEqual(['dbName', 'deviceId', 'identity', 'lastActive']);
    store.close();
  });
});
