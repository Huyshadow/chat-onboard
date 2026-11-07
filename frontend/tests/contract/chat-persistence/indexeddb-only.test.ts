import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { createBlobSourceRegistry } from '../../../src/chat/adapters/storage/blob-source-registry';
import { openIndexedDbStore } from '../../../src/chat/adapters/storage/indexeddb-store';
import { createLogger } from '../../../src/platform/logger';
import { batch, msg } from './cases';

const deps = (idb: IDBFactory, dbName: string) => ({ idb, keyRange: IDBKeyRange, dbName, sources: createBlobSourceRegistry(), log: createLogger([]) });

function openRaw(idb: IDBFactory, name: string, version: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = idb.open(name, version);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('blocked'));
  });
}

describe('indexeddb only', () => {
  it('versionchange closes the store', async () => {
    const idb = new IDBFactory();
    const store = await openIndexedDbStore(deps(idb, 'chat-vc'));
    const upgraded = await Promise.race([
      openRaw(idb, 'chat-vc', 2),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('upgrade did not complete within 1s')), 1000)),
    ]);
    expect(upgraded.version).toBe(2);
    upgraded.close();
    store.close();
  });

  it('identities are isolated', async () => {
    const idb = new IDBFactory();
    const first = await openIndexedDbStore(deps(idb, 'chat-a-web-1'));
    const second = await openIndexedDbStore(deps(idb, 'chat-b-web-2'));
    await first.append(batch(1, [msg(1, 1)], 1));
    expect((await first.readHistory(1, { limit: 50 })).messages).toHaveLength(1);
    expect(await second.readHistory(1, { limit: 50 })).toEqual({ messages: [], hasMore: false });
    first.close();
    second.close();
  });

  it('open rejects a newer on-disk version', async () => {
    const idb = new IDBFactory();
    (await openRaw(idb, 'chat-newer', 5)).close();
    await expect(openIndexedDbStore(deps(idb, 'chat-newer'))).rejects.toThrow();
  });
});
