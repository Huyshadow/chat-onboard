import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CACHED_PER_CONV, DB_NAME, DB_VERSION, openChatCache } from '../../src/renderer/features/chat/adapters/cache/cache-db';
import { CachedMessage } from '../../src/renderer/features/chat/adapters/cache/cache-schema';
import { createChatSearch } from '../../src/renderer/features/chat/adapters/search/search-client';
import { searchCache } from '../../src/renderer/features/chat/adapters/search/search-core';
import { bodyMatcher } from '../../src/shared/text/body-matcher';
import { foldTerm } from '../../src/shared/text/fold';

const folds = vi.hoisted(() => ({ calls: 0 }));

vi.mock('../../src/shared/text/fold', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/text/fold')>();
  return {
    ...actual,
    foldTerm: (raw: string) => {
      folds.calls++;
      return actual.foldTerm(raw);
    },
  };
});

afterEach(() => vi.restoreAllMocks());

const env = () => ({ indexedDB: new IDBFactory(), IDBKeyRange });
const msg = (convId: number, seq: number, body = `m${seq}`) => ({
  convId,
  seq,
  clientMsgId: null,
  sender: 'alice',
  body,
  ts: seq,
  mine: false,
  state: 'sent' as const,
  attachment: null,
});

describe('chat cache (IndexedDB)', () => {
  it('stores sent messages by identity and conversation, in seq order, and skips pending ones', async () => {
    const cache = await openChatCache(env());
    await cache.putMessages('bob@localhost:7001', [msg(1, 2), msg(1, 1), { ...msg(1, 3), seq: null, state: 'pending' as const }]);
    await cache.putMessages('alice@localhost:7001', [msg(1, 9)]);
    expect((await cache.recent('bob@localhost:7001', 1)).map((m) => m.seq)).toEqual([1, 2]);
  });

  it(`keeps only the newest ${CACHED_PER_CONV} per conversation`, async () => {
    const cache = await openChatCache(env());
    await cache.putMessages('b', Array.from({ length: CACHED_PER_CONV + 5 }, (_, i) => msg(1, i + 1)));
    const kept = await cache.recent('b', 1, 1_000);
    expect(kept).toHaveLength(CACHED_PER_CONV);
    expect(kept[0]!.seq).toBe(6);
  });

  it('keeps drafts per conversation and deletes an emptied one', async () => {
    const cache = await openChatCache(env());
    await cache.saveDraft('b', 1, 'half typed');
    expect(await cache.loadDraft('b', 1)).toBe('half typed');
    expect(await cache.loadDraft('b', 2)).toBe('');
    await cache.saveDraft('b', 1, '');
    expect(await cache.loadDraft('b', 1)).toBe('');
  });

  it('sign-out clears one identity and leaves the others', async () => {
    const cache = await openChatCache(env());
    await cache.putMessages('bob', [msg(1, 1)]);
    await cache.putMessages('alice', [msg(1, 1)]);
    await cache.saveDraft('bob', 1, 'x');
    await cache.clearIdentity('bob');
    expect(await cache.recent('bob', 1)).toEqual([]);
    expect(await cache.loadDraft('bob', 1)).toBe('');
    expect(await cache.recent('alice', 1)).toHaveLength(1);
  });
});

describe('chat search', () => {
  it('folds accents and needs every word', () => {
    const match = bodyMatcher('tieng VIET')!;
    expect(match(foldTerm('Học tiếng Việt mỗi ngày'))).toBe(true);
    expect(match(foldTerm('tiếng Anh'))).toBe(false);
    expect(bodyMatcher('   ')).toBeNull();
  });

  it('scans only one identity, newest first', async () => {
    const e = env();
    const cache = await openChatCache(e);
    await cache.putMessages('bob', [msg(1, 1, 'gặp lúc 7 giờ'), msg(2, 5, 'Gặp nhé'), msg(1, 2, 'không')]);
    await cache.putMessages('alice', [msg(1, 9, 'gap ok')]);
    const hits = await searchCache(cache.db, e, 'bob', 'gap');
    expect(hits.map((h) => [h.convId, h.seq])).toEqual([[2, 5], [1, 1]]);
  });

  it('delivers only the newest answer from the worker (latest-wins)', async () => {
    const posted: { requestId: number }[] = [];
    const fake = { postMessage: (m: { requestId: number }) => posted.push(m), terminate: () => undefined, onmessage: null as ((e: MessageEvent) => void) | null };
    const search = createChatSearch(() => fake as unknown as Worker);
    const first = search.search('bob', 'ga');
    const second = search.search('bob', 'gap');
    const reply = (requestId: number) => fake.onmessage!({ data: { requestId, ok: true, hits: [{ convId: 1, seq: requestId, sender: 'a', body: 'x', ts: 1 }] } } as MessageEvent);
    reply(2);
    reply(1);
    expect(await second).toHaveLength(1);
    expect(await first).toBeNull();
  });
});

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** A database exactly as build v1 left it: two stores, rows with no folded body. */
async function openV1(factory: IDBFactory, rows: unknown[]) {
  const open = factory.open(DB_NAME, 1);
  open.onupgradeneeded = () => {
    open.result.createObjectStore('messages', { keyPath: ['identity', 'convId', 'seq'] });
    open.result.createObjectStore('drafts', { keyPath: ['identity', 'convId'] });
  };
  const db = await request(open);
  const tx = db.transaction('messages', 'readwrite');
  for (const row of rows) tx.objectStore('messages').put(row);
  await new Promise<void>((resolve) => (tx.oncomplete = () => resolve()));
  db.close();
}

const row = (seq: number, body: string) => ({ identity: 'bob', convId: 1, seq, sender: 'alice', body, ts: seq, mine: false });

describe('chat cache cost (P10)', () => {
  it('upgrades a v1 database by folding every stored body once, and search uses it', async () => {
    const factory = new IDBFactory();
    await openV1(factory, [row(1, 'Gặp lúc 7 giờ'), row(2, 'không'), { ...row(3, 'x'), body: 42 }]);
    const cache = await openChatCache({ indexedDB: factory, IDBKeyRange });
    expect(cache.db.version).toBe(DB_VERSION);
    const stored = await request(cache.db.transaction('messages').objectStore('messages').getAll());
    expect(stored.map((r: { folded?: unknown }) => r.folded)).toEqual(['gap luc 7 gio', 'khong', undefined]);
    expect((await searchCache(cache.db, { indexedDB: factory, IDBKeyRange }, 'bob', 'GAP')).map((h) => h.seq)).toEqual([1]);
    expect((await cache.recent('bob', 1)).map((m) => m.seq)).toEqual([1, 2]);
    cache.close();
  });

  it('stores the folded body with each message', async () => {
    const cache = await openChatCache(env());
    await cache.putMessages('bob', [msg(1, 1, 'Tiếng Việt')]);
    const [stored] = await request(cache.db.transaction('messages').objectStore('messages').getAll());
    expect(stored).toMatchObject({ seq: 1, body: 'Tiếng Việt', folded: 'tieng viet' });
  });

  it('search folds the query once and validates only the rows that match, not every row', async () => {
    const e = env();
    const cache = await openChatCache(e);
    await cache.putMessages('bob', [...Array.from({ length: 100 }, (_, i) => msg(1, i + 1, `chào ${i}`)), msg(1, 101, 'Gặp nhé'), msg(1, 102, 'gap')]);
    folds.calls = 0;
    const parse = vi.spyOn(CachedMessage, 'safeParse');
    const hits = await searchCache(cache.db, e, 'bob', 'gặp');
    expect(hits.map((h) => h.seq)).toEqual([102, 101]);
    expect(folds.calls).toBe(1);
    expect(parse.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('putMessages writes only rows that are new or changed', async () => {
    const cache = await openChatCache(env());
    const page = Array.from({ length: 50 }, (_, i) => msg(1, i + 1));
    await cache.putMessages('bob', page);
    const put = vi.spyOn(IDBObjectStore.prototype, 'put');
    await cache.putMessages('bob', page);
    expect(put).not.toHaveBeenCalled();
    await cache.putMessages('bob', [...page.slice(1, 49), msg(1, 50, 'edited'), msg(1, 51)]);
    expect(put.mock.calls.map(([value]) => (value as { seq: number }).seq).sort((a, b) => a - b)).toEqual([50, 51]);
    expect((await cache.recent('bob', 1, 2)).map((m) => [m.seq, m.body])).toEqual([
      [50, 'edited'],
      [51, 'm51'],
    ]);
  });

  it('recent() reads only the newest rows instead of the whole conversation', async () => {
    const cache = await openChatCache(env());
    await cache.putMessages('bob', Array.from({ length: CACHED_PER_CONV }, (_, i) => msg(1, i + 1)));
    const getAll = vi.spyOn(IDBObjectStore.prototype, 'getAll');
    expect((await cache.recent('bob', 1, 3)).map((m) => m.seq)).toEqual([198, 199, 200]);
    expect(getAll).not.toHaveBeenCalled();
  });
});
