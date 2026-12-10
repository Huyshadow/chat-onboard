import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { openChatSessionStore } from '../../../src/chat/adapters/storage/chat-session-store';
import { createBlobSourceRegistry } from '../../../src/chat/adapters/storage/blob-source-registry';
import { openIndexedDbStore } from '../../../src/chat/adapters/storage/indexeddb-store';
import { CHAT_DB_VERSION } from '../../../src/chat/adapters/storage/indexeddb-schema';
import { createLogger } from '../../../src/platform/logger';
import type { LogRow } from '../../../src/shared/domain/chat-domain';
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

// No real connection is held open to block the upgrade. This factory reproduces the browser's event order
// for a blocked open that later succeeds: `blocked` first, then `success` once the other connection closes.
function blockedThenOpenedFactory(): { idb: IDBFactory; closed: () => number } {
  let closes = 0;
  const db = { close: () => { closes++; } } as unknown as IDBDatabase;
  const idb = {
    open() {
      const request: Record<string, unknown> = { result: db };
      setTimeout(() => {
        (request.onblocked as () => void)();
        setTimeout(() => (request.onsuccess as () => void)(), 0);
      }, 0);
      return request;
    },
  } as unknown as IDBFactory;
  return { idb, closed: () => closes };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

describe('indexeddb only', () => {
  it('versionchange closes the store', async () => {
    const idb = new IDBFactory();
    const store = await openIndexedDbStore(deps(idb, 'chat-vc'));
    const upgraded = await Promise.race([
      openRaw(idb, 'chat-vc', CHAT_DB_VERSION + 1),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('upgrade did not complete within 1s')), 1000)),
    ]);
    expect(upgraded.version).toBe(CHAT_DB_VERSION + 1);
    upgraded.close();
    store.close();
  });

  it('versionchange fires onClosed once, logs chat.store_closed, and later writes fail', async () => {
    const idb = new IDBFactory();
    const events: Record<string, unknown>[] = [];
    const log = createLogger([(line) => { const { ts: _ts, level: _level, ...rest } = JSON.parse(line) as Record<string, unknown>; events.push(rest); }]);
    const store = await openIndexedDbStore({ ...deps(idb, 'chat-vc-signal'), log });
    const closed = vi.fn();
    store.onClosed(closed);
    (await openRaw(idb, 'chat-vc-signal', CHAT_DB_VERSION + 1)).close();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual({ event: 'chat.store_closed' });
    expect((await store.append(batch(1, [msg(1, 1)], 1))).ok).toBe(false);
  });

  it('close() does not fire onClosed (only external closes are reported)', async () => {
    const idb = new IDBFactory();
    const store = await openIndexedDbStore(deps(idb, 'chat-own-close'));
    const closed = vi.fn();
    store.onClosed(closed);
    store.close();
    await tick();
    expect(closed).not.toHaveBeenCalled();
  });

  it('a blocked open that later succeeds leaves no connection open', async () => {
    const { idb, closed } = blockedThenOpenedFactory();
    await expect(openIndexedDbStore(deps(idb, 'chat-blocked'))).rejects.toThrow('chat store upgrade blocked by another tab');
    await tick();
    expect(closed()).toBe(1);
  });

  it('a blocked session-store open that later succeeds leaves no connection open', async () => {
    const { idb, closed } = blockedThenOpenedFactory();
    await expect(openChatSessionStore({ idb, now: () => 1, newId: () => 'x' })).rejects.toThrow('chat store upgrade blocked by another tab');
    await tick();
    expect(closed()).toBe(1);
  });

  describe('writer epoch fence', () => {
    const capture = () => {
      const events: Record<string, unknown>[] = [];
      const log = createLogger([(line) => { const { ts: _ts, level: _level, ...rest } = JSON.parse(line) as Record<string, unknown>; events.push(rest); }]);
      return { events, log };
    };

    it('reports E_FENCED on a stale batch and leaves the current writer’s row intact', async () => {
      const idb = new IDBFactory();
      const opts = { ...deps(idb, 'chat-fence-batch'), fenced: true };
      const stale = await openIndexedDbStore(opts);
      const holder = await openIndexedDbStore(opts);
      try {
        const row = { clientMsgId: '100', convId: 1, body: 'queued', ts: 100, status: 'pending', attempts: 0 } as const;
        await holder.writeBatch([{ op: 'saveUnsent', row }]);
        await expect(stale.writeBatch([{ op: 'setStatus', clientMsgId: '100', status: 'failed' }]))
          .rejects.toMatchObject({ code: 'E_FENCED' });
        expect(await holder.loadUnsent()).toEqual([row]);
      } finally {
        stale.close();
        holder.close();
      }
    });

    it('stale epoch save aborts and leaves the new holder\'s outbox intact', async () => {
      const idb = new IDBFactory();
      const { events, log } = capture();
      const stale = await openIndexedDbStore({ ...deps(idb, 'chat-fence-save'), log, fenced: true });
      expect(await stale.save(snapshot({ 1: { cursor: 0, lastSeq: 0, readSeq: 0 } }, [entry('a1')]))).toEqual({ ok: true });

      const holder = await openIndexedDbStore({ ...deps(idb, 'chat-fence-save'), fenced: true });
      expect(await holder.save(snapshot({ 1: { cursor: 0, lastSeq: 0, readSeq: 0 } }, [entry('b1')]))).toEqual({ ok: true });

      expect(await stale.save(snapshot({ 1: { cursor: 0, lastSeq: 0, readSeq: 0 } }, []))).toEqual({ ok: false });
      expect(events).toContainEqual({ event: 'chat.writer_fenced', epoch: 1 });
      expect(events.some((e) => e.event === 'chat.state_save_failed')).toBe(false);

      const again = await openIndexedDbStore(deps(idb, 'chat-fence-save'));
      expect([...(await again.load()).outbox.keys()]).toEqual(['b1']);
      again.close();
      holder.close();
      stale.close();
    });

    it('stale epoch append aborts and does not rewind the cursor', async () => {
      const idb = new IDBFactory();
      const { events, log } = capture();
      const stale = await openIndexedDbStore({ ...deps(idb, 'chat-fence-append'), log, fenced: true });
      expect((await stale.append(batch(1, [msg(1, 1)], 1))).ok).toBe(true);

      const holder = await openIndexedDbStore({ ...deps(idb, 'chat-fence-append'), fenced: true });
      expect((await holder.append(batch(1, [msg(1, 2)], 2, 2))).ok).toBe(true);

      expect((await stale.append(batch(1, [msg(1, 3)], 1, 3))).ok).toBe(false);
      expect(events).toContainEqual({ event: 'chat.writer_fenced', epoch: 1 });
      expect(events.some((e) => e.event === 'chat.append_failed')).toBe(false);

      const again = await openIndexedDbStore(deps(idb, 'chat-fence-append'));
      expect((await again.load()).convs.get(1)?.cursor).toBe(2);
      expect((await again.readHistory(1, { limit: 50 })).messages.map((m) => m.serverId)).toEqual([1, 2]);
      again.close();
      holder.close();
      stale.close();
    });

    it('the current holder keeps writing, and unfenced stores ignore the epoch', async () => {
      const idb = new IDBFactory();
      const holder = await openIndexedDbStore({ ...deps(idb, 'chat-fence-ok'), fenced: true });
      expect((await holder.append(batch(1, [msg(1, 1)], 1))).ok).toBe(true);
      expect(await holder.save(snapshot({ 1: { cursor: 1, lastSeq: 1, readSeq: 0 } }, [entry('k1')]))).toEqual({ ok: true });

      const plain = await openIndexedDbStore(deps(idb, 'chat-fence-ok'));
      expect((await plain.append(batch(1, [msg(1, 2)], 2, 2))).ok).toBe(true);
      expect(await plain.save(snapshot({ 1: { cursor: 2, lastSeq: 2, readSeq: 0 } }, []))).toEqual({ ok: true });
      holder.close();
      plain.close();
    });
  });

  it('My reacts reads through the reacts ownerId index', async () => {
    const idb = new IDBFactory();
    const store = await openIndexedDbStore(deps(idb, 'chat-reacts-index'));
    store.close();
    const raw = await openRaw(idb, 'chat-reacts-index', CHAT_DB_VERSION);
    try {
      const reacts = raw.transaction('reacts', 'readonly').objectStore('reacts');
      expect(reacts.keyPath).toBe('reactKey');
      expect(Array.from(reacts.indexNames)).toContain('ownerId');
      expect(reacts.index('ownerId').keyPath).toBe('ownerId');
    } finally {
      raw.close();
    }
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
    (await openRaw(idb, 'chat-newer', CHAT_DB_VERSION + 1)).close();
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
    expect((await again.readHistory(1, { limit: 50 })).messages.map((m) => m.serverId)).toEqual([1]);
    expect([...(await again.load()).outbox.keys()]).toEqual(['401']);
    again.close();
  });
  it('applyUpdates: a throw inside the transaction leaves messages, the view head and pts as they were', async () => {
    const idb = new IDBFactory();
    const store = await openIndexedDbStore(deps(idb, 'chat-apply-atomic'));
    await store.applyUpdates({ messages: [msg(1, 1)], pts: 3 });
    // A function cannot be cloned into the store, so this put throws after every other write of the page was queued.
    const poisoned = { ...msg(1, 3), body: () => 'x' } as unknown as ReturnType<typeof msg>;
    await expect(store.applyUpdates({ messages: [msg(1, 2), poisoned], pts: 9 })).rejects.toBeDefined();
    expect(await store.loadPts()).toBe(3);
    const raw = await openRaw(idb, 'chat-apply-atomic', CHAT_DB_VERSION);
    const convs = await new Promise<{ convId: number; lastSeq: number }[]>((resolve, reject) => {
      const req = raw.transaction('convs').objectStore('convs').getAll();
      req.onsuccess = () => resolve(req.result as { convId: number; lastSeq: number }[]);
      req.onerror = () => reject(req.error);
    });
    expect(convs.map((c) => [c.convId, c.lastSeq])).toEqual([[1, 1]]);
    const rows = await new Promise<{ serverId: number }[]>((resolve, reject) => {
      const req = raw.transaction('messages').objectStore('messages').getAll();
      req.onsuccess = () => resolve(req.result as { serverId: number }[]);
      req.onerror = () => reject(req.error);
    });
    expect(rows.map((r) => r.serverId)).toEqual([1]);
    raw.close();
    // The store still works.
    await store.applyUpdates({ messages: [msg(1, 2)], pts: 9 });
    expect(await store.loadPts()).toBe(9);
    store.close();
  });

  it('a conv_state row written before synced_id was dropped keeps working, and loses the old field on its next rewrite', async () => {
    const idb = new IDBFactory();
    const first = await openIndexedDbStore(deps(idb, 'chat-legacy-synced'));
    await first.applyUpdates({ messages: [msg(1, 1)], pts: 1 });
    first.close();
    const raw = await openRaw(idb, 'chat-legacy-synced', CHAT_DB_VERSION);
    await new Promise<void>((resolve, reject) => {
      const tx = raw.transaction('convState', 'readwrite');
      tx.objectStore('convState').put({ convId: 1, syncedId: 1, historyFrom: null });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    raw.close();
    const store = await openIndexedDbStore(deps(idb, 'chat-legacy-synced'));
    await store.saveHistory(1, [msg(1, 1)], 1);
    expect(await store.loadHistoryFrom(1)).toBe(1);
    store.close();
    const after = await openRaw(idb, 'chat-legacy-synced', CHAT_DB_VERSION);
    const row = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const req = after.transaction('convState').objectStore('convState').get(1);
      req.onsuccess = () => resolve(req.result as Record<string, unknown>);
      req.onerror = () => reject(req.error);
    });
    after.close();
    expect(row).toEqual({ convId: 1, historyFrom: 1 });
  });

  it('applyReactLog: a row that throws leaves the earlier rows of the page, the cursor and the stored counts unwritten', async () => {
    const idb = new IDBFactory();
    const store = await openIndexedDbStore(deps(idb, 'chat-apply-react-atomic'));
    const row = (seq: number, m: number, user: string, key = 'heart'): LogRow => ({ seq, msg: m, user, key, op: 'add', amount: 1, at: '2026-12-03T10:00:00Z' });
    await store.applyUpdates({ messages: [msg(1, 1), msg(1, 2)], pts: 3 });
    await store.applyReactLog(1, [row(1, 1, 'alice')], 1);
    // An empty react key is refused by the store's own check before anything is queued: the first row's write never happens.
    const poisoned = { ...row(3, 2, 'bob'), key: '' };
    await expect(store.applyReactLog(1, [row(2, 1, 'alice'), poisoned], 3)).rejects.toBeDefined();
    expect(await store.messageReacts(1, 1)).toMatchObject({ rows: [{ userId: '', reactKey: 'heart', count: 1 }], reactionRev: 1 });
    expect(await store.messageReacts(1, 2)).toMatchObject({ rows: [], reactionRev: 0 });
    expect(await store.reactLastSeq(1)).toBe(1);
    store.close();
  });

  it('applyUpdates, saveServerOffset and the account row use the identity the store was opened with', async () => {
    const idb = new IDBFactory();
    const store = await openIndexedDbStore({ ...deps(idb, 'chat-account'), account: { userId: 'alice', deviceId: 'web-1' } });
    await store.saveServerOffset(-30);
    await store.applyUpdates({ messages: [], pts: 2 });
    const raw = await openRaw(idb, 'chat-account', CHAT_DB_VERSION);
    const rows = await new Promise<unknown[]>((resolve, reject) => {
      const req = raw.transaction('accountStore').objectStore('accountStore').getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    expect(rows).toEqual([{ userId: 'alice', deviceId: 'web-1', pts: 2, serverOffset: -30 }]);
    raw.close();
    store.close();
  });
});

describe('indexeddb only: the chat list reaction line (v12)', () => {
  it('reactLatest is the newest reaction by someone else on my messages, per chat', async () => {
    const idb = new IDBFactory();
    const store = await openIndexedDbStore({ ...deps(idb, 'chat-react-latest'), account: { userId: 'bob', deviceId: 'd1' } });
    const mine = (convId: number, seq: number) => ({ ...msg(convId, seq), sender: 'bob' });
    expect((await store.append(batch(1, [mine(1, 1), mine(1, 2), msg(1, 3)], 3, 1))).ok).toBe(true);
    expect((await store.append(batch(2, [mine(2, 1)], 1, 2))).ok).toBe(true);
    const add = (seq: number, m: number, user: string, key: string, time: string): LogRow => ({ seq, msg: m, user, key, op: 'add', amount: 1, at: time });
    await store.applyReactLog(1, [
      add(1, 1, 'alice', 'heart', '2026-12-02T10:00:00Z'),
      // My own reaction is never someone else's; carol's is the newest of the others.
      add(2, 2, 'bob', 'wow', '2026-12-02T12:00:00Z'),
      add(3, 2, 'carol', 'wow', '2026-12-02T11:00:00Z'),
      // Somebody else's message says nothing about mine.
      add(4, 3, 'dave', 'like', '2026-12-02T13:00:00Z'),
    ], 4);
    expect([...(await store.reactLatest())]).toEqual([[1, { at: Date.parse('2026-12-02T11:00:00Z'), by: 'carol', emoji: 'wow' }]]);
    store.close();
  });
});
