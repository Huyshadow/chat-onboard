import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { openChatCache } from '../../src/renderer/features/chat/adapters/cache/cache-db';
import { createChatSearch } from '../../src/renderer/features/chat/adapters/search/search-client';
import { searchCache } from '../../src/renderer/features/chat/adapters/search/search-core';

// IndexedDB is storage the page shares with anything else running on its origin, and it outlives code
// versions. A row is data from the past, not a value of the TypeScript type we wrote it with.

const good = (seq: number, body: string) => ({ identity: 'bob', convId: 1, seq, sender: 'alice', body, ts: seq, mine: false });

async function seeded(rows: unknown[]) {
  const e = { indexedDB: new IDBFactory(), IDBKeyRange };
  const cache = await openChatCache(e);
  const tx = cache.db.transaction('messages', 'readwrite');
  for (const row of rows) tx.objectStore('messages').put(row);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  return { cache, e };
}

describe('chat cache rows are parsed, not cast', () => {
  const rows = [
    good(1, 'gap one'),
    { identity: 'bob', convId: 1, seq: 2, sender: 'alice', ts: 2, mine: false },
    { ...good(3, 'gap three'), body: 42 },
    { ...good(4, 'gap four'), ts: 'yesterday' },
    good(5, 'gap five'),
  ];

  it('search skips malformed rows and still answers with the good ones', async () => {
    const { cache, e } = await seeded(rows);
    const hits = await searchCache(cache.db, e, 'bob', 'gap');
    expect(hits.map((h) => h.seq)).toEqual([5, 1]);
  });

  it('recent() skips malformed rows', async () => {
    const { cache } = await seeded(rows);
    expect((await cache.recent('bob', 1)).map((m) => m.seq)).toEqual([1, 5]);
  });

  it('a malformed draft reads as no draft', async () => {
    const { cache } = await seeded([]);
    const tx = cache.db.transaction('drafts', 'readwrite');
    tx.objectStore('drafts').put({ identity: 'bob', convId: 1, text: { html: '<img onerror=x>' } });
    await new Promise<void>((resolve) => (tx.oncomplete = () => resolve()));
    expect(await cache.loadDraft('bob', 1)).toBe('');
  });
});

describe('search worker failures', () => {
  function fakeWorker() {
    const fake = {
      posted: [] as unknown[],
      terminated: false,
      postMessage: (m: unknown) => fake.posted.push(m),
      terminate: () => (fake.terminated = true),
      onmessage: null as ((e: MessageEvent) => void) | null,
      onerror: null as ((e: ErrorEvent) => void) | null,
      onmessageerror: null as ((e: MessageEvent) => void) | null,
    };
    return fake;
  }

  it('a worker crash resolves every waiter with null and the next search starts a fresh worker', async () => {
    const workers = [fakeWorker(), fakeWorker()];
    let made = 0;
    const search = createChatSearch(() => workers[made++] as unknown as Worker);
    const waiting = search.search('bob', 'gap');
    workers[0]!.onerror!({} as ErrorEvent);
    expect(await waiting).toBeNull();
    expect(workers[0]!.terminated).toBe(true);
    void search.search('bob', 'gap');
    expect(made).toBe(2);
    expect(workers[1]!.posted).toHaveLength(1);
  });

  it('a worker that cannot be created answers null instead of throwing', async () => {
    const search = createChatSearch(() => {
      throw new TypeError('worker URL not allowed');
    });
    await expect(search.search('bob', 'gap')).resolves.toBeNull();
  });

  it('a reply that does not match the schema is dropped, not delivered', async () => {
    const w = fakeWorker();
    const search = createChatSearch(() => w as unknown as Worker);
    const waiting = search.search('bob', 'gap');
    w.onmessage!({ data: { requestId: 1, ok: true, hits: [{ convId: 1, body: 'no seq' }] } } as MessageEvent);
    w.onmessage!({ data: { requestId: 1, ok: true, hits: [{ convId: 1, seq: 1, sender: 'a', body: 'ok', ts: 1 }] } } as MessageEvent);
    expect(await waiting).toEqual([{ convId: 1, seq: 1, sender: 'a', body: 'ok', ts: 1 }]);
  });
});
