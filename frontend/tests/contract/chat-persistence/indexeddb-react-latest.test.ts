import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { openIndexedDbStore } from '../../../src/chat/adapters/storage/indexeddb-store';
import { createBlobSourceRegistry } from '../../../src/chat/adapters/storage/blob-source-registry';
import { createLogger } from '../../../src/platform/logger';
import type { LogRow } from '../../../src/shared/domain/chat-domain';
import { batch, msg } from './cases';

// The chat list's "X reacted" line (v12): one `convLastReact` pointer per chat, kept by the same transactions that write the reactions.
const open = (name: string) =>
  openIndexedDbStore({ idb: new IDBFactory(), keyRange: IDBKeyRange, dbName: name, sources: createBlobSourceRegistry(), log: createLogger([]), account: { userId: 'bob', deviceId: 'd1' } });
const mine = (convId: number, seq: number) => ({ ...msg(convId, seq), sender: 'bob' });
const T = (hhmm: string) => `2026-12-02T${hhmm}:00Z`;
const add = (seq: number, m: number, user: string, key: string, at: string): LogRow => ({ seq, msg: m, user, key, op: 'add', amount: 1, at });
const clear = (seq: number, m: number, user: string, key: string, at: string): LogRow => ({ seq, msg: m, user, key, op: 'clear', amount: 1, at });
const line = async (store: Awaited<ReturnType<typeof open>>, convId = 1) => (await store.reactLatest()).get(convId) ?? null;

describe('indexeddb: reactLatest keeps one pointer per chat', () => {
  it('picks the newest reaction across my messages, older ones never replace it', async () => {
    const store = await open('rl-newest');
    await store.append(batch(1, [mine(1, 1), mine(1, 2), mine(1, 3)], 3));
    await store.applyReactLog(1, [add(1, 1, 'alice', 'heart', T('10:00')), add(2, 2, 'carol', 'wow', T('12:00')), add(3, 3, 'dave', 'like', T('11:00'))], 3);
    expect(await line(store)).toEqual({ at: Date.parse(T('12:00')), by: 'carol', emoji: 'wow' });
    store.close();
  });

  it('clearing the newest falls back to the next newest, then to none', async () => {
    const store = await open('rl-clear');
    await store.append(batch(1, [mine(1, 1), mine(1, 2)], 2));
    await store.applyReactLog(1, [add(1, 1, 'alice', 'heart', T('10:00')), add(2, 2, 'carol', 'wow', T('12:00'))], 2);
    await store.applyReactLog(1, [clear(3, 2, 'carol', 'wow', T('13:00'))], 3);
    expect(await line(store)).toEqual({ at: Date.parse(T('10:00')), by: 'alice', emoji: 'heart' });
    await store.applyReactLog(1, [clear(4, 1, 'alice', 'heart', T('14:00'))], 4);
    expect(await line(store)).toBeNull();
    store.close();
  });

  it('a newer tap of the same member on the pointer message moves the pointer, an older entry left on it does not stay', async () => {
    const store = await open('rl-same-msg');
    await store.append(batch(1, [mine(1, 1), mine(1, 2)], 2));
    await store.applyReactLog(1, [add(1, 2, 'alice', 'heart', T('09:00')), add(2, 1, 'carol', 'wow', T('10:00')), add(3, 1, 'carol', 'like', T('11:00'))], 3);
    expect(await line(store)).toEqual({ at: Date.parse(T('11:00')), by: 'carol', emoji: 'like' });
    await store.applyReactLog(1, [clear(4, 1, 'carol', 'like', T('12:00'))], 4);
    expect(await line(store)).toEqual({ at: Date.parse(T('10:00')), by: 'carol', emoji: 'wow' });
    store.close();
  });

  it('recalling the message the pointer is on falls back', async () => {
    const store = await open('rl-recall');
    await store.append(batch(1, [mine(1, 1), mine(1, 2)], 2));
    await store.applyReactLog(1, [add(1, 1, 'alice', 'heart', T('10:00')), add(2, 2, 'carol', 'wow', T('12:00'))], 2);
    await store.applyUpdates({ messages: [], syncedIds: new Map(), pts: 5, recalls: [{ convId: 1, serverId: 2 }] });
    expect(await line(store)).toEqual({ at: Date.parse(T('10:00')), by: 'alice', emoji: 'heart' });
    await store.applyUpdates({ messages: [], syncedIds: new Map(), pts: 6, recalls: [{ convId: 1, serverId: 1 }] });
    expect(await line(store)).toBeNull();
    store.close();
  });

  it('a message not stored yet never counts, and counts once it is stored as mine', async () => {
    const store = await open('rl-unknown');
    await store.append(batch(1, [mine(1, 1)], 1));
    await store.applyReactLog(1, [add(1, 1, 'alice', 'heart', T('10:00')), add(2, 7, 'carol', 'wow', T('12:00'))], 2);
    expect(await line(store)).toEqual({ at: Date.parse(T('10:00')), by: 'alice', emoji: 'heart' });
    await store.applyUpdates({ messages: [mine(1, 7)], syncedIds: new Map([[1, 7]]), pts: 5 });
    expect(await line(store)).toEqual({ at: Date.parse(T('12:00')), by: 'carol', emoji: 'wow' });
    store.close();
  });

  it("someone else's message never sets it, also when stored after its reactions", async () => {
    const store = await open('rl-others');
    await store.append(batch(1, [msg(1, 1)], 1));
    await store.applyReactLog(1, [add(1, 1, 'alice', 'heart', T('10:00')), add(2, 7, 'carol', 'wow', T('12:00'))], 2);
    expect(await line(store)).toBeNull();
    await store.applyUpdates({ messages: [msg(1, 7)], syncedIds: new Map([[1, 7]]), pts: 5 });
    expect(await line(store)).toBeNull();
    store.close();
  });

  it('a recalled message stored later does not count', async () => {
    const store = await open('rl-late-recalled');
    await store.applyReactLog(1, [add(1, 4, 'carol', 'wow', T('12:00'))], 1);
    await store.saveHistory(1, [{ ...mine(1, 4), recalled: true }], 4);
    expect(await line(store)).toBeNull();
    store.close();
  });

  it('wiping a chat (too far behind) or the cache removes the pointer', async () => {
    const store = await open('rl-wipe');
    await store.append(batch(1, [mine(1, 1)], 1));
    await store.append(batch(2, [mine(2, 1)], 1, 2));
    await store.applyReactLog(1, [add(1, 1, 'alice', 'heart', T('10:00'))], 1);
    await store.applyReactLog(2, [add(1, 1, 'alice', 'heart', T('10:00'))], 1);
    expect([...(await store.reactLatest()).keys()].sort()).toEqual([1, 2]);
    await store.applyUpdates({ messages: [], syncedIds: new Map(), pts: 9, snapshot: true, heads: [{ convId: 1, lastServerId: 9, readId: 0 }] } as never);
    expect([...(await store.reactLatest()).keys()]).toEqual([2]);
    await store.clearCacheKeepUnsent();
    expect((await store.reactLatest()).size).toBe(0);
    store.close();
  });

  it('keeps one record per reacted message', async () => {
    const idb = new IDBFactory();
    const store = await openIndexedDbStore({ idb, keyRange: IDBKeyRange, dbName: 'rl-one-record', sources: createBlobSourceRegistry(), log: createLogger([]), account: { userId: 'bob', deviceId: 'd1' } });
    await store.append(batch(1, [mine(1, 1), mine(1, 2)], 2));
    await store.applyReactLog(1, [add(1, 1, 'alice', 'heart', T('10:00')), add(2, 1, 'carol', 'wow', T('10:30')), add(3, 1, 'bob', 'heart', T('10:40')), add(4, 2, 'alice', 'like', T('11:00')), clear(5, 2, 'alice', 'like', T('11:30'))], 5);
    store.close();
    const raw = await new Promise<IDBDatabase>((resolve, reject) => { const r = idb.open('rl-one-record'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const rows = await new Promise<unknown[]>((resolve, reject) => { const r = raw.transaction('messageReacts').objectStore('messageReacts').getAll(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    raw.close();
    expect(rows).toEqual([{
      convId: 1, serverId: 1, reacts: { alice: { heart: 1 }, bob: { heart: 1 }, carol: { wow: 1 } },
      reactedAt: { alice: { heart: Date.parse(T('10:00')) }, carol: { wow: Date.parse(T('10:30')) } },
    }]);
  });
});
