import 'fake-indexeddb/auto';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openChatCache, type ChatCache } from '../../src/renderer/features/chat/adapters/cache/cache-db';
import { createChatSearch } from '../../src/renderer/features/chat/adapters/search/search-client';
import { searchCache } from '../../src/renderer/features/chat/adapters/search/search-core';

type Handlers = { onsuccess?: () => void; onerror?: () => void; onblocked?: () => void; onupgradeneeded?: () => void; result?: unknown; error?: unknown };

afterEach(() => vi.unstubAllGlobals());

function stubbedFactory() {
  const request: Handlers = {};
  const factory = { open: () => request } as unknown as IDBFactory;
  return { request, env: { indexedDB: factory, IDBKeyRange } };
}

describe('openChatCache', () => {
  it('opens the browser database when no environment is given', async () => {
    const cache = await openChatCache();
    await cache.saveDraft('bob', 1, 'x');
    expect(await cache.loadDraft('bob', 1)).toBe('x');
    cache.close();
  });

  it('rejects with the open error, and says an upgrade was blocked by another window', async () => {
    const a = stubbedFactory();
    const failed = openChatCache(a.env);
    a.request.error = new Error('disk full');
    a.request.onerror!();
    await expect(failed).rejects.toThrow('disk full');

    const b = stubbedFactory();
    const blocked = openChatCache(b.env);
    b.request.onblocked!();
    await expect(blocked).rejects.toThrow('blocked by another window');
  });

  it('closes its connection when another window asks to upgrade', async () => {
    const t = stubbedFactory();
    const close = vi.fn();
    const db: { onversionchange?: () => void; close(): void } = { close };
    const opened = openChatCache(t.env);
    t.request.result = db;
    t.request.onsuccess!();
    await opened;
    db.onversionchange!();
    expect(close).toHaveBeenCalled();
  });
});

describe('cache transaction failures', () => {
  async function withFakeTx(use: (cache: ChatCache, tx: Record<string, unknown>, store: Record<string, unknown>) => Promise<void>) {
    const cache = await openChatCache({ indexedDB: new IDBFactory(), IDBKeyRange });
    const store: Record<string, unknown> = { put: () => undefined, delete: () => undefined };
    const tx: Record<string, unknown> = { objectStore: () => store };
    vi.spyOn(cache.db, 'transaction').mockReturnValue(tx as never);
    await use(cache, tx, store);
  }

  it('a failed write rejects with the transaction error, an abort without one with a generic error', async () => {
    await withFakeTx(async (cache, tx) => {
      const write = cache.saveDraft('bob', 1, 'x');
      tx.error = new Error('quota');
      (tx.onerror as () => void)();
      await expect(write).rejects.toThrow('quota');

      tx.error = null;
      const aborted = cache.saveDraft('bob', 1, 'y');
      (tx.onabort as () => void)();
      await expect(aborted).rejects.toThrow('transaction aborted');
    });
  });

  it('a failed read rejects with the request error', async () => {
    await withFakeTx(async (cache, _tx, store) => {
      const getRequest: Handlers = {};
      store.get = () => getRequest;
      const read = cache.loadDraft('bob', 1);
      getRequest.error = new Error('read failed');
      getRequest.onerror!();
      await expect(read).rejects.toThrow('read failed');
    });
  });

  it('a failed cursor rejects recent() and searchCache()', async () => {
    await withFakeTx(async (cache, _tx, store) => {
      const cursor: Handlers = {};
      store.openCursor = () => cursor;
      const recent = cache.recent('bob', 1);
      cursor.error = new Error('cursor failed');
      cursor.onerror!();
      await expect(recent).rejects.toThrow('cursor failed');

      const search = searchCache(cache.db, { indexedDB: new IDBFactory(), IDBKeyRange }, 'bob', 'hello');
      cursor.error = new Error('scan failed');
      cursor.onerror!();
      await expect(search).rejects.toThrow('scan failed');
    });
  });
});

describe('createChatSearch default worker', () => {
  it('starts a module worker through the trusted URL and shuts it down on dispose', async () => {
    const made: { url: unknown; options: unknown; terminated: boolean; posted: unknown[]; onmessage?: (e: { data: unknown }) => void }[] = [];
    vi.stubGlobal(
      'Worker',
      class {
        terminated = false;
        posted: unknown[] = [];
        onmessage?: (e: { data: unknown }) => void;
        constructor(
          public url: unknown,
          public options: unknown,
        ) {
          made.push(this);
        }
        postMessage(m: unknown) {
          this.posted.push(m);
        }
        terminate() {
          this.terminated = true;
        }
      },
    );
    const search = createChatSearch();
    const pending = search.search('bob', 'hi');
    expect(made).toHaveLength(1);
    expect(made[0]!.options).toEqual({ type: 'module' });
    expect(made[0]!.posted).toEqual([{ requestId: 1, identity: 'bob', query: 'hi' }]);
    search.dispose();
    expect(made[0]!.terminated).toBe(true);
    expect(await pending).toBeNull();
  });
});
