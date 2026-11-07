import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { createBlobSourceRegistry } from '../../../src/chat/adapters/storage/blob-source-registry';
import { openIndexedDbStore } from '../../../src/chat/adapters/storage/indexeddb-store';
import { createLogger } from '../../../src/platform/logger';
import { batch, entry, msg, snapshot } from './cases';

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

  it('writes after close report failure', async () => {
    const idb = new IDBFactory();
    const events: Record<string, unknown>[] = [];
    const log = createLogger([(line) => { const { ts: _ts, level: _level, ...rest } = JSON.parse(line) as Record<string, unknown>; events.push(rest); }]);
    const store = await openIndexedDbStore({ ...deps(idb, 'chat-closed'), log });
    // Control: the same writes succeed before close, so the failure below comes from close() and not from the inputs.
    expect((await store.append(batch(1, [msg(1, 1)], 1))).ok).toBe(true);
    expect(await store.save(snapshot({ 1: { cursor: 1, lastSeq: 1, readSeq: 0 } }, [entry('401')]))).toEqual({ ok: true });
    expect(events).toEqual([]);

    store.close();
    const withinASecond = <T>(work: Promise<T>) =>
      Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('write did not settle within 1s')), 1000))]);
    const appended = await withinASecond(store.append(batch(1, [msg(1, 2)], 2)));
    expect(appended.ok).toBe(false);
    expect(await withinASecond(store.save(snapshot({ 1: { cursor: 2, lastSeq: 2, readSeq: 0 } }, [])))).toEqual({ ok: false });
    expect(events).toEqual([
      { event: 'chat.append_failed', convId: 1, count: 1, code: 'E_IDB' },
      { event: 'chat.state_save_failed', code: 'E_IDB' },
    ]);
    await withinASecond(store.flush());

    // Nothing from the closed store reached the database.
    const again = await openIndexedDbStore(deps(idb, 'chat-closed'));
    expect((await again.readHistory(1, { limit: 50 })).messages.map((m) => m.seq)).toEqual([1]);
    expect([...(await again.load()).outbox.keys()]).toEqual(['401']);
    again.close();
  });
});
