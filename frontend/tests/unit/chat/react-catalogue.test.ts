// v1/5 Task 3: the device's react catalogue (spec §6.5, ERD `reacts`) over a real SQLite store.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatalogueReact, ReactsApi } from '../../../src/chat/adapters/server/reacts-api';
import { CATALOGUE_REFRESH_MS, createReactCatalogue, recordOf, type ReactCatalogueDeps } from '../../../src/chat/application/reactions/react-catalogue';
import { openChatDatabase, type ChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { createLogger } from '../../../src/platform/logger';
import type { ReactPartName, ReactPartRef } from '../../../src/shared/domain/chat-domain';

const log = createLogger([]);
const cleanups: (() => void)[] = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });

function sqliteStore(): ReactCatalogueDeps['store'] & { db: ChatDatabase } {
  const dir = mkdtempSync(join(tmpdir(), 'react-catalogue-'));
  const db = openChatDatabase({ file: join(dir, 'chat.db'), key: randomBytes(32), log });
  cleanups.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    db,
    reacts: async () => db.reactions.reacts(),
    upsertReacts: async (rows, rev) => db.reactions.upsertReacts(rows, rev),
    reactsRev: async () => db.reactions.reactsRev(),
    setReactPart: async (k, rev, part, path) => db.reactions.setReactPart(k, rev, part, path),
  };
}

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const PNG = (tag: string) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new TextEncoder().encode(tag)]);
const LOTTIE = (tag: string) => new TextEncoder().encode(JSON.stringify({ v: '5.7.0', fr: 60, ip: 0, op: 90, nm: tag, layers: [] }));

/** The bytes the fake media service holds, by media id; `partsOf` makes a react's `idle` (PNG) + `hover` (Lottie) and registers them. */
const media = new Map<string, Uint8Array>();
function partsOf(key: string, rev = 1, names: ReactPartName[] = ['idle', 'hover']): Partial<Record<ReactPartName, ReactPartRef>> {
  const out: Partial<Record<ReactPartName, ReactPartRef>> = {};
  for (const name of names) {
    const tag = `${key}@${rev}/${name}`;
    const body = name === 'idle' ? PNG(tag) : LOTTIE(tag);
    const mediaId = `media-${tag}`;
    media.set(mediaId, body);
    out[name] = { mediaId, sha256: sha(body), bytes: body.byteLength };
  }
  return out;
}

const builtin = (key: string, n: number, rev = 1): CatalogueReact => ({
  reactKey: key, reactId: `00000000-0000-7000-8000-00000000000${n}`, name: key, ownerId: null, rev, deleted: false,
  renderer: 'svg', staticPath: `reacts/${key}/1.svg`, animationPath: null, sha256: '0'.repeat(64), parts: partsOf(key, rev),
});
const custom = (key: string, owner: string, over: Partial<CatalogueReact> = {}): CatalogueReact => ({
  reactKey: key, reactId: `id-${key}-${over.rev ?? 1}`, name: key, ownerId: owner, rev: 1, deleted: false,
  renderer: 'png', staticPath: `media/still-${key}-${over.rev ?? 1}`, animationPath: null, sha256: 'a'.repeat(64), parts: partsOf(key, over.rev ?? 1), ...over,
});

/** A server: the catalogue rows by key (newest version) with a change counter per row. */
function fakeServer() {
  const rows = new Map<string, { r: CatalogueReact; change: number }>();
  let change = 0;
  const api = {
    list: vi.fn(async (since: number, keys: readonly string[] = []) => {
      const out = [...rows.values()].filter(({ r, change: c }) => c > since && (r.ownerId === null || r.ownerId === 'me' || keys.includes(r.reactKey)));
      return { reacts: out.map((x) => x.r), rev: Math.max(since, ...out.map((x) => x.change)) };
    }),
    byKey: vi.fn(async (key: string) => rows.get(key)?.r ?? null),
  } satisfies Pick<ReactsApi, 'list' | 'byKey'>;
  return { api, put: (r: CatalogueReact) => rows.set(r.reactKey, { r, change: ++change }), drop: (key: string) => rows.delete(key) };
}

type Entry = { level: string; event: string; [k: string]: unknown };

function setup(opts: { concurrency?: number; bundled?: Record<string, string>; random?: () => number; preloadDelayMs?: number; preloadAfterOnline?: boolean; refreshMs?: number; onEvent?: (event: string, fields: Record<string, unknown>) => void } = {}) {
  media.clear();
  const server = fakeServer();
  const store = sqliteStore();
  const lines: Entry[] = [];
  const recorder = {
    debug: (event: string, f?: Record<string, unknown>) => lines.push({ level: 'debug', event, ...f }),
    info: (event: string, f?: Record<string, unknown>) => lines.push({ level: 'info', event, ...f }),
    warn: (event: string, f?: Record<string, unknown>) => lines.push({ level: 'warn', event, ...f }),
  };
  const seen: { event: string; [k: string]: unknown }[] = [];
  const gets: string[] = [];
  const disk = new Set<string>();
  let online = true;
  const onlineCbs = new Set<() => void>();
  const catalogue = createReactCatalogue({
    user: 'me', api: server.api, store, log: recorder, ...(opts.random && { random: opts.random }), ...(opts.preloadDelayMs !== undefined && { preloadDelayMs: opts.preloadDelayMs }), ...(opts.preloadAfterOnline && { preloadAfterOnline: true }), ...(opts.refreshMs !== undefined && { refreshMs: opts.refreshMs }), ...(opts.bundled && { bundled: (k: string, p: ReactPartName) => opts.bundled![`${k}/${p}`] ?? null }), observe: { emit: (event, fields) => { seen.push({ event, ...fields }); opts.onEvent?.(event, fields); } },
    parts: {
      fetch: async (mediaId) => {
        gets.push(mediaId);
        const body = media.get(mediaId);
        if (!body) throw Object.assign(new Error('missing'), { status: 404, retryable: false });
        return body;
      },
      files: {
        has: async (s) => disk.has(s),
        save: async (s) => { disk.add(s); return `r/${s}`; },
        url: (p) => `media://${p}`,
        text: async () => '',
      },
      online: () => online,
      onOnline: (cb) => { onlineCbs.add(cb); return () => onlineCbs.delete(cb); },
      ...(opts.concurrency && { concurrency: opts.concurrency }),
    },
  });
  const stored = async (key: string) => (await store.reacts()).find((r) => r.reactKey === key);
  return {
    server, store, catalogue, stored, gets, lines, seen, disk,
    events: (name: string) => lines.filter((l) => l.event === name),
    setOnline(v: boolean) { online = v; if (v) for (const cb of [...onlineCbs]) cb(); },
  };
}
const localPaths = (r: { parts: Partial<Record<ReactPartName, { localPath?: string }>> } | undefined) =>
  Object.fromEntries(Object.entries(r?.parts ?? {}).map(([n, p]) => [n, p?.localPath ?? null]));

describe('react catalogue', () => {
  it('sync asks since the stored rev, stores the cursor with the rows, and downloads nothing', async () => {
    const t = setup();
    t.server.put(builtin('like', 1));
    t.server.put(custom('mine', 'me'));
    await t.catalogue.sync();
    expect(t.server.api.list).toHaveBeenLastCalledWith(0, []);
    expect(await t.store.reactsRev()).toBe(2);
    await t.catalogue.settled();
    expect(t.gets).toEqual([]);
    expect(Object.keys((await t.stored('like'))!.parts).sort()).toEqual(['hover', 'idle']); // the rows and their parts are stored
    expect(localPaths(await t.stored('like'))).toEqual({ idle: null, hover: null });
    await t.catalogue.sync();
    expect(t.server.api.list).toHaveBeenLastCalledWith(2, []);
    await t.catalogue.settled();
    expect(t.gets).toEqual([]);
  });

  it('want(key, part) downloads that one part and no other', async () => {
    const t = setup();
    t.server.put(builtin('like', 1));
    await t.catalogue.sync();
    t.catalogue.want('like', 'idle');
    await t.catalogue.settled();
    const like = await t.stored('like');
    expect(localPaths(like)).toEqual({ idle: `r/${like!.parts.idle!.sha256}`, hover: null });
    expect(t.gets).toEqual(['media-like@1/idle']);
    // Asked again (a pill scrolled back in): nothing is fetched twice.
    t.catalogue.want('like', 'idle');
    await t.catalogue.settled();
    expect(t.gets).toEqual(['media-like@1/idle']);
    t.catalogue.want('like', 'hover');
    await t.catalogue.settled();
    expect(Object.values(localPaths(await t.stored('like'))).every((p) => p !== null)).toBe(true);
    expect(t.gets).toEqual(['media-like@1/idle', 'media-like@1/hover']);
  });

  it('want() of a part the react does not have does nothing', async () => {
    const t = setup();
    t.server.put(builtin('like', 1));
    await t.catalogue.sync();
    t.catalogue.want('like', 'around');
    await t.catalogue.settled();
    expect(t.gets).toEqual([]);
  });

  it('wanted parts go to the front: the last react wanted is downloaded first', async () => {
    const t = setup({ concurrency: 1 });
    t.setOnline(false);
    for (const [i, k] of ['a', 'b', 'c'].entries()) t.server.put(builtin(k, i + 1));
    await t.catalogue.sync();
    t.catalogue.want('a', 'idle');
    t.catalogue.want('b', 'idle');
    t.catalogue.want('c', 'idle');
    await vi.waitFor(async () => expect(t.events('react.queue_paused')).toHaveLength(1));
    t.setOnline(true);
    await t.catalogue.settled();
    expect(t.gets.map((id) => id.split('@')[0])).toEqual(['media-c', 'media-b', 'media-a']);
  });

  it('need() on a stored key downloads nothing; an unknown key is looked up and stored, with no download', async () => {
    const t = setup();
    t.server.put(builtin('a', 1));
    await t.catalogue.sync();
    t.catalogue.need('a');
    t.server.put(custom('theirs', 'bob'));
    t.catalogue.need('theirs');
    await vi.waitFor(() => expect(t.server.api.byKey).toHaveBeenCalledWith('theirs'));
    await t.catalogue.settled();
    expect((await t.stored('theirs'))?.rev).toBe(1);
    expect(t.gets).toEqual([]);
  });

  it('want() on an unknown key looks it up, then downloads only that part', async () => {
    const t = setup();
    t.server.put(builtin('a', 1));
    await t.catalogue.sync();
    t.server.put(custom('theirs', 'bob'));
    t.catalogue.want('theirs', 'hover');
    await t.catalogue.settled();
    expect(t.server.api.byKey).toHaveBeenCalledWith('theirs');
    expect(t.gets).toEqual(['media-theirs@1/hover']);
    const row = await t.stored('theirs');
    expect(localPaths(row)).toEqual({ idle: null, hover: `r/${row!.parts.hover!.sha256}` });
  });

  it('rev + 1 → old paths dropped; the page wants the new part again and only that is downloaded', async () => {
    const t = setup();
    t.server.put(custom('bobs', 'bob'));
    t.catalogue.want('bobs', 'idle');
    t.catalogue.want('bobs', 'hover');
    await t.catalogue.settled();
    const first = await t.stored('bobs');
    expect(Object.values(localPaths(first)).every((p) => p !== null)).toBe(true);
    // Bob replaces only the animation: a sync asks about the other-owner keys it stores.
    const next = custom('bobs', 'bob', { rev: 2, sha256: 'b'.repeat(64), parts: { ...partsOf('bobs', 2, ['hover']), idle: first!.parts.idle! } });
    t.server.put(next);
    await t.catalogue.sync();
    expect(t.server.api.list).toHaveBeenLastCalledWith(0, ['bobs']);
    await t.catalogue.settled();
    expect(t.gets.filter((id) => id.endsWith('/hover'))).toEqual(['media-bobs@1/hover']); // the sync fetched nothing
    const dropped = await t.stored('bobs');
    expect(localPaths(dropped).hover).toBeNull();
    t.catalogue.want('bobs', 'hover');
    await t.catalogue.settled();
    const row = await t.stored('bobs');
    expect(row).toMatchObject({ rev: 2, sha256: 'b'.repeat(64) });
    expect(Object.values(localPaths(row)).every((p) => p !== null)).toBe(true);
    // The idle bytes did not change (same sha256): its file is kept, only the new hover was fetched.
    expect(t.gets.filter((id) => id.endsWith('/idle'))).toHaveLength(1);
    expect(t.gets.filter((id) => id.endsWith('/hover'))).toEqual(['media-bobs@1/hover', 'media-bobs@2/hover']);
  });

  it('deleted hides from picker list but still draws on old messages', async () => {
    const t = setup();
    t.server.put(custom('gone', 'me'));
    await t.catalogue.sync();
    t.catalogue.want('gone', 'idle');
    t.catalogue.want('gone', 'hover');
    await t.catalogue.settled();
    t.server.put(custom('gone', 'me', { rev: 2, deleted: true, parts: (await t.stored('gone'))!.parts }));
    await t.catalogue.sync();
    await t.catalogue.settled();
    const row = await t.stored('gone');
    expect(row).toMatchObject({ deleted: true, rev: 2 });
    expect(Object.values(localPaths(row)).every((p) => p !== null)).toBe(true);
    expect(t.gets).toHaveLength(2); // same bytes: not fetched again
    expect(t.store.db.reactions.myReacts('me').map((r) => r.reactKey)).not.toContain('gone');
  });

  it('My reacts = owner_id = me via the index', async () => {
    const t = setup();
    t.server.put(builtin('like', 1));
    t.server.put(custom('m1', 'me'));
    t.server.put(custom('m2', 'me'));
    t.server.put(custom('theirs', 'bob'));
    await t.catalogue.sync();
    t.catalogue.need('theirs');
    await t.catalogue.settled();
    expect(t.store.db.reactions.myReacts('me').map((r) => r.reactKey).sort()).toEqual(['m1', 'm2']);
  });

  it('5 failed lookups of a key → 5 min cooldown: no request meanwhile (react.lookup_cooldown warn), then asked again', async () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const t = setup({ random: () => 0.5 });
      t.server.api.byKey.mockRejectedValue(Object.assign(new Error('down'), { status: 503, retryable: true }));
      for (let i = 0; i < 5; i++) {
        t.catalogue.want('flaky', 'idle');
        await t.catalogue.settled();
      }
      expect(t.server.api.byKey).toHaveBeenCalledTimes(5);
      expect(t.lines.filter((l) => l.event === 'react.lookup_cooldown')).toEqual([expect.objectContaining({ level: 'warn', key: 'flaky', tries: 5, cooldown_ms: 300_000 })]);
      t.catalogue.want('flaky', 'idle');
      t.catalogue.need('flaky');
      t.catalogue.prefetch(['flaky']);
      await t.catalogue.settled();
      expect(t.server.api.byKey).toHaveBeenCalledTimes(5);
      // Another key is not held back.
      t.catalogue.need('other');
      await t.catalogue.settled();
      expect(t.server.api.byKey).toHaveBeenCalledTimes(6);
      // 5 min later (random 0.5: exactly 5 min) the key is asked for again, with fresh tries.
      now += 300_000;
      t.server.api.byKey.mockImplementation(async () => custom('flaky', 'bob'));
      t.catalogue.want('flaky', 'idle');
      await t.catalogue.settled();
      expect(t.server.api.byKey).toHaveBeenCalledTimes(7);
      expect(await t.stored('flaky')).toBeDefined();
    } finally {
      clock.mockRestore();
    }
  });

  it('a lookup that succeeds clears its failures: 4 fails, 1 success, then 4 more fails do not cool it down', async () => {
    const t = setup();
    const fail = () => t.server.api.byKey.mockRejectedValueOnce(Object.assign(new Error('down'), { status: 503, retryable: true }));
    for (let i = 0; i < 4; i++) { fail(); t.catalogue.need('k'); await t.catalogue.settled(); }
    t.server.api.byKey.mockResolvedValueOnce(null); // a 404 is an answer: the key is not on the server
    t.catalogue.need('k');
    await t.catalogue.settled();
    await t.catalogue.sync(); // forgets the 404
    for (let i = 0; i < 4; i++) { fail(); t.catalogue.need('k'); await t.catalogue.settled(); }
    expect(t.lines.filter((l) => l.event === 'react.lookup_cooldown')).toEqual([]);
    expect(t.server.api.byKey).toHaveBeenCalledTimes(9);
  });

  it('stop() while a lookup or a sync is in flight: what comes back is not stored, and nothing new starts', async () => {
    const t = setup();
    let answer!: () => void;
    t.server.put(custom('late', 'bob'));
    const real = t.server.api.byKey.getMockImplementation()!;
    t.server.api.byKey.mockImplementationOnce(async (key: string) => { await new Promise<void>((r) => { answer = r; }); return real(key); });
    let page!: () => void;
    const list = t.server.api.list.getMockImplementation()!;
    t.server.api.list.mockImplementationOnce(async (since: number, keys?: readonly string[]) => { await new Promise<void>((r) => { page = r; }); return list(since, keys); });
    t.catalogue.need('late');
    const synced = t.catalogue.sync().catch(() => undefined);
    await vi.waitFor(() => expect(answer).toBeDefined());
    await vi.waitFor(() => expect(page).toBeDefined());
    t.catalogue.stop();
    answer();
    page();
    await synced;
    await t.catalogue.settled();
    expect(await t.stored('late')).toBeUndefined();
    t.catalogue.need('other');
    t.catalogue.want('late', 'idle');
    await t.catalogue.settled();
    expect(t.server.api.byKey).toHaveBeenCalledTimes(1);
    expect(t.lines.filter((l) => l.event === 'chat.react_asset_failed')).toEqual([]);
  });

  it('a part whose file is gone (missingFile): its path is cleared and it is downloaded again (react.part_file_gone)', async () => {
    const t = setup();
    t.server.put(custom('gone', 'bob'));
    t.catalogue.want('gone', 'idle');
    await t.catalogue.settled();
    const row = await t.stored('gone');
    expect(row!.parts.idle!.localPath).toBeDefined();
    t.disk.delete(row!.parts.idle!.sha256); // the browser evicted it / someone deleted it
    t.catalogue.want('gone', 'idle', { missingFile: true });
    await t.catalogue.settled();
    expect(t.gets.filter((id) => id.endsWith('/idle'))).toHaveLength(2);
    expect(t.disk.has(row!.parts.idle!.sha256)).toBe(true);
    expect((await t.stored('gone'))!.parts.idle!.localPath).toBeDefined();
    expect(t.lines.filter((l) => l.event === 'react.part_file_gone')).toEqual([expect.objectContaining({ level: 'info', key: 'gone', rev: 1, part: 'idle' })]);
  });

  it('missingFile while the file is still there: nothing is cleared or fetched (the read failed for another reason)', async () => {
    const t = setup();
    t.server.put(custom('here', 'bob'));
    t.catalogue.want('here', 'idle');
    await t.catalogue.settled();
    const before = await t.stored('here');
    t.catalogue.want('here', 'idle', { missingFile: true });
    await t.catalogue.settled();
    expect(await t.stored('here')).toEqual(before);
    expect(t.gets.filter((id) => id.endsWith('/idle'))).toHaveLength(1);
    expect(t.lines.filter((l) => l.event === 'react.part_file_gone')).toEqual([]);
  });

  it('missingFile on a bundled part changes nothing (the build has it)', async () => {
    const t = setup({ bundled: { 'like/idle': partsOf('like', 1).idle!.sha256 } });
    t.server.put(builtin('like', 1));
    await t.catalogue.sync();
    t.catalogue.want('like', 'idle');
    await t.catalogue.settled();
    const before = await t.stored('like');
    expect(before!.parts.idle!.localPath).toBe('bundled:like/idle');
    t.catalogue.want('like', 'idle', { missingFile: true });
    await t.catalogue.settled();
    expect(await t.stored('like')).toEqual(before);
    expect(t.gets).toEqual([]);
  });

  describe('cleanup at startup (desktop: the files can be listed)', () => {
    /** A catalogue over a store that already has rows, and a files folder with these names. */
    async function boot(names: string[], opts: { failLoad?: boolean; failRemove?: boolean } = {}) {
      const store = sqliteStore();
      const kept = custom('kept', 'bob');
      const retired = custom('retired', 'bob', { rev: 2, deleted: true });
      await store.upsertReacts([recordOf(kept), recordOf(retired)], 2);
      const folder = new Set(names);
      const removed: string[] = [];
      const lines: Entry[] = [];
      const log = {
        debug: (event: string, f?: Record<string, unknown>) => lines.push({ level: 'debug', event, ...f }),
        info: (event: string, f?: Record<string, unknown>) => lines.push({ level: 'info', event, ...f }),
        warn: (event: string, f?: Record<string, unknown>) => lines.push({ level: 'warn', event, ...f }),
      };
      const reads = vi.fn(() => (opts.failLoad ? Promise.reject(new Error('db busy')) : store.reacts()));
      const catalogue = createReactCatalogue({
        user: 'me', api: fakeServer().api, store: { ...store, reacts: reads }, log,
        parts: {
          fetch: async () => new Uint8Array(),
          files: {
            has: async (s) => folder.has(s), save: async (s) => `r/${s}`, url: (p) => p, text: async () => '',
            list: async () => ({ parts: [...folder].filter((n) => !n.endsWith('.tmp')), temps: [...folder].filter((n) => n.endsWith('.tmp')) }),
            remove: async (n) => { if (opts.failRemove) throw new Error('EBUSY'); removed.push(n); folder.delete(n); },
          },
          online: () => true, onOnline: () => () => undefined,
        },
      });
      return { catalogue, folder, removed, lines, kept, retired, reads };
    }

    it('deletes the files no row points to and the temp files; keeps every part a row names (a retired react too)', async () => {
      const keepShas = (r: CatalogueReact) => Object.values(r.parts).map((p) => p!.sha256);
      const orphan = 'f'.repeat(64);
      const t0 = custom('kept', 'bob');
      const t1 = custom('retired', 'bob', { rev: 2, deleted: true });
      const t = await boot([...keepShas(t0), ...keepShas(t1), orphan, `${orphan}.x.tmp`]);
      await t.catalogue.load();
      expect(t.removed.sort()).toEqual([orphan, `${orphan}.x.tmp`].sort());
      expect([...t.folder].sort()).toEqual([...keepShas(t0), ...keepShas(t1)].sort());
      expect(t.lines.filter((l) => l.event === 'react.parts_cleaned')).toEqual([expect.objectContaining({ level: 'info', removed: 1, temps: 1, kept: keepShas(t0).length + keepShas(t1).length })]);
      // Once per session: a second load does not list again.
      t.folder.add('e'.repeat(64));
      await t.catalogue.load();
      await t.catalogue.sync().catch(() => undefined);
      expect(t.folder.has('e'.repeat(64))).toBe(true);
    });

    it('the rows could not be read: nothing is deleted (react.cleanup_skipped)', async () => {
      const t = await boot(['f'.repeat(64)], { failLoad: true });
      await expect(t.catalogue.load()).rejects.toThrow('db busy');
      expect(t.removed).toEqual([]);
      expect(t.lines.filter((l) => l.event === 'react.cleanup_skipped')).toEqual([expect.objectContaining({ level: 'warn' })]);
    });

    it('a file that cannot be removed is logged (react.parts_clean_failed); the load still succeeds', async () => {
      const t = await boot(['f'.repeat(64)], { failRemove: true });
      await expect(t.catalogue.load()).resolves.toBeUndefined();
      expect(t.folder.has('f'.repeat(64))).toBe(true);
      expect(t.lines.filter((l) => l.event === 'react.parts_clean_failed')).toEqual([expect.objectContaining({ level: 'warn' })]);
    });

    it('a part saved after the load is never swept: downloads wait for the cleanup', async () => {
      const t = await boot([]);
      t.catalogue.want('kept', 'idle');
      await t.catalogue.settled();
      expect(t.removed).toEqual([]);
    });
  });

  it('a failed sync is reported (react.catalog_sync_failed, warn, to the observer too) with the step and status, and still rejects', async () => {
    const t = setup();
    t.server.api.list.mockRejectedValueOnce(Object.assign(new Error('reacts unavailable (503)'), { status: 503, kind: 'unavailable' }));
    await expect(t.catalogue.sync()).rejects.toThrow('503');
    const fields = { since_rev: 0, step: 'list', status: 503, kind: 'unavailable', error: expect.stringContaining('503'), ms: expect.any(Number) };
    expect(t.lines.filter((l) => l.event === 'react.catalog_sync_failed')).toEqual([{ level: 'warn', event: 'react.catalog_sync_failed', ...fields }]);
    expect(t.seen.filter((e) => e.event === 'react.catalog_sync_failed')).toEqual([{ event: 'react.catalog_sync_failed', ...fields }]);
    // The next sync works and says so.
    await t.catalogue.sync();
    expect(t.seen.filter((e) => e.event === 'react.catalog_synced')).toHaveLength(1);
  });

  it('404 lookup → stays placeholder, asked again only after next sync', async () => {
    const t = setup();
    t.catalogue.need('hidden');
    await t.catalogue.settled();
    t.catalogue.want('hidden', 'idle'); // a want of a key the server does not show is not asked either
    await t.catalogue.settled();
    expect(t.server.api.byKey).toHaveBeenCalledTimes(1);
    expect(await t.stored('hidden')).toBeUndefined();
    await t.catalogue.sync();
    t.server.put(custom('hidden', 'bob'));
    t.catalogue.want('hidden', 'idle');
    t.catalogue.want('hidden', 'hover');
    await t.catalogue.settled();
    expect(t.server.api.byKey).toHaveBeenCalledTimes(2);
    expect(Object.values(localPaths(await t.stored('hidden'))).every((p) => p !== null)).toBe(true);
  });

  it('a part that got a 4xx stays a placeholder (null localPath), is not asked again for that rev, and is for the next rev', async () => {
    const t = setup();
    const r = custom('flaky', 'bob');
    t.server.put(r);
    const good = media.get(r.parts.hover!.mediaId)!;
    media.delete(r.parts.hover!.mediaId); // the media service answers 404 (dropped, not retried)
    t.catalogue.want('flaky', 'idle');
    t.catalogue.want('flaky', 'hover');
    await t.catalogue.settled();
    expect(localPaths(await t.stored('flaky'))).toEqual({ idle: expect.any(String), hover: null });
    media.set(r.parts.hover!.mediaId, good);
    t.catalogue.want('flaky', 'hover');
    await t.catalogue.settled();
    expect(localPaths(await t.stored('flaky')).hover).toBeNull();
    expect(t.gets.filter((id) => id.endsWith('/hover'))).toEqual(['media-flaky@1/hover']);
    // Bob replaces it (rev 2): a new part, asked for again.
    t.server.put(custom('flaky', 'bob', { rev: 2, sha256: 'b'.repeat(64) }));
    await t.catalogue.sync();
    t.catalogue.want('flaky', 'hover');
    await t.catalogue.settled();
    expect(localPaths(await t.stored('flaky')).hover).not.toBeNull();
  });

  it('a row stored with empty parts (an older browser database) makes sync ask since_rev=0', async () => {
    const t = setup();
    t.server.put(builtin('like', 1));
    t.server.put(builtin('fire', 2));
    await t.catalogue.sync();
    await t.catalogue.settled();
    await t.catalogue.sync();
    expect(t.server.api.list).toHaveBeenLastCalledWith(2, []); // every stored row has parts: the cursor is used
    // An older database held `like` without parts (and the cursor 2).
    await t.store.upsertReacts([{ ...(await t.stored('like'))!, parts: {} }], 2);
    await t.catalogue.refresh();
    await t.catalogue.sync();
    const call = t.server.api.list.mock.calls.at(-1)!;
    expect(call[0]).toBe(0);
    await t.catalogue.settled();
    expect(Object.keys((await t.stored('like'))!.parts).sort()).toEqual(['hover', 'idle']);
    await t.catalogue.sync();
    expect(t.server.api.list.mock.calls.at(-1)![0]).toBe(2); // filled: back to the cursor
    // A retired (deleted) row without parts does not force a full sync.
    await t.store.upsertReacts([{ ...(await t.stored('fire'))!, parts: {}, deleted: true, rev: 3 }], 2);
    await t.catalogue.sync();
    expect(t.server.api.list.mock.calls.at(-1)![0]).toBe(2);
  });

  it('a burst of saved parts is one re-read of the catalogue (one onReady)', async () => {
    const t = setup();
    for (const [i, k] of ['a', 'b', 'c'].entries()) t.server.put(builtin(k, i + 1));
    await t.catalogue.sync();
    await t.catalogue.settled();
    t.setOnline(false);
    const seen: number[] = [];
    t.catalogue.onReady((rows) => seen.push(rows.length));
    for (const k of ['a', 'b', 'c']) for (const part of ['idle', 'hover'] as const) t.catalogue.want(k, part);
    await vi.waitFor(async () => expect(t.events('react.queue_paused')).toHaveLength(1));
    // All six parts are saved in the same tick once the queue runs; one refresh tells the page.
    t.setOnline(true);
    await t.catalogue.settled();
    expect(seen.length).toBeLessThanOrEqual(4); // 6 parts + 6 saves would be 6+ reads without batching
    expect((await t.stored('a'))?.parts.idle?.localPath).toBeDefined();
  });

  it('react.catalog_synced: info when the server sent rows, debug when it sent none; no queued count (nothing is queued)', async () => {
    const t = setup();
    t.server.put(builtin('like', 1));
    await t.catalogue.sync();
    await t.catalogue.settled();
    await t.catalogue.sync();
    const synced = t.events('react.catalog_synced');
    expect(synced[0]).toMatchObject({ level: 'info', since_rev: 0, rev: 1, reacts: 1, ms: expect.any(Number) });
    expect(synced[1]).toMatchObject({ level: 'debug', since_rev: 1, rev: 1, reacts: 0 });
    expect(synced[0]).not.toHaveProperty('queued');
    // The observer hears the same two events with the same fields (and no level).
    const observed = t.seen.filter((e) => e.event === 'react.catalog_synced');
    expect(observed).toEqual(synced.map(({ level: _l, ...rest }) => rest));
  });

  it('works with no parts dependency (nothing is downloaded)', async () => {
    media.clear();
    const server = fakeServer();
    const store = sqliteStore();
    const catalogue = createReactCatalogue({ user: 'me', api: server.api, store, log });
    server.put(builtin('like', 1));
    await catalogue.sync();
    catalogue.want('like', 'idle');
    await catalogue.settled();
    expect((await store.reacts())[0]?.parts.idle?.localPath).toBeUndefined();
  });

  it('a bundled part whose sha256 equals the server one counts as downloaded at sync: no fetch, localPath bundled:<key>/<part>', async () => {
    // The bundle holds like/idle with the server's hash; like/hover differs (a replaced file).
    const like = builtin('like', 1);
    const bundled = { 'like/idle': like.parts.idle!.sha256, 'like/hover': 'f'.repeat(64) };
    const u = setup({ bundled });
    u.server.put(builtin('like', 1));
    await u.catalogue.sync();
    await u.catalogue.settled();
    expect(localPaths(await u.stored('like'))).toEqual({ idle: 'bundled:like/idle', hover: null });
    expect(u.gets).toEqual([]);
    // The part the bundle does not hold downloads when it is wanted.
    u.catalogue.want('like', 'hover');
    await u.catalogue.settled();
    const row = await u.stored('like');
    expect(localPaths(row)).toEqual({ idle: 'bundled:like/idle', hover: `r/${row!.parts.hover!.sha256}` });
    expect(u.gets).toEqual([row!.parts.hover!.mediaId]);
    expect(u.disk.has(row!.parts.idle!.sha256)).toBe(false);
  });

  it('want() of a bundled part records it (a key looked up after the sync) and fetches nothing', async () => {
    const like = builtin('like', 1);
    const u = setup({ bundled: { 'like/idle': like.parts.idle!.sha256 } });
    u.server.put(like);
    u.catalogue.want('like', 'idle'); // unknown key: looked up, then the bundled part is recorded
    await u.catalogue.settled();
    expect((await u.stored('like'))!.parts.idle!.localPath).toBe('bundled:like/idle');
    expect(u.gets).toEqual([]);
  });

  it('server replace beats bundled: a different sha256 is fetched when wanted and the bundled file is not recorded', async () => {
    const u = setup({ bundled: { 'like/idle': 'e'.repeat(64) } });
    u.server.put(builtin('like', 1));
    await u.catalogue.sync();
    // Until the fetch is saved the part has no localPath (the pill shows the placeholder), never a bundled one.
    const before = await u.stored('like');
    expect(before!.parts.idle!.localPath).toBeUndefined();
    u.catalogue.want('like', 'idle');
    await u.catalogue.settled();
    const row = await u.stored('like');
    expect(row!.parts.idle!.localPath).toBe(`r/${row!.parts.idle!.sha256}`);
    expect(u.gets).toContain(row!.parts.idle!.mediaId);
    expect(u.events('react.part_bundled')).toEqual([]);
  });

  it('a replace (rev + 1) of a bundled react drops bundled: and downloads the new part when wanted', async () => {
    const first = builtin('like', 1);
    const u = setup({ bundled: { 'like/idle': first.parts.idle!.sha256 } });
    u.server.put(first);
    await u.catalogue.sync();
    await u.catalogue.settled();
    expect((await u.stored('like'))!.parts.idle!.localPath).toBe('bundled:like/idle');
    u.server.put(builtin('like', 1, 2));
    await u.catalogue.sync();
    await u.catalogue.settled();
    expect((await u.stored('like'))!.parts.idle!.localPath).toBeUndefined();
    u.catalogue.want('like', 'idle');
    await u.catalogue.settled();
    const row = await u.stored('like');
    expect(row!.rev).toBe(2);
    expect(row!.parts.idle!.localPath).toBe(`r/${row!.parts.idle!.sha256}`);
  });

  it('react.part_bundled is a debug line and an observer event, once per part', async () => {
    const like = builtin('like', 1);
    const u = setup({ bundled: { 'like/idle': like.parts.idle!.sha256 } });
    u.server.put(builtin('like', 1));
    await u.catalogue.sync();
    await u.catalogue.settled();
    await u.catalogue.sync();
    await u.catalogue.settled();
    u.catalogue.want('like', 'idle');
    await u.catalogue.settled();
    expect(u.events('react.part_bundled')).toEqual([{ level: 'debug', event: 'react.part_bundled', key: 'like', part: 'idle' }]);
    expect(u.seen.filter((e) => e.event === 'react.part_bundled')).toEqual([{ event: 'react.part_bundled', key: 'like', part: 'idle' }]);
  });

  describe('prefetch', () => {
    // A react with every part a tap and a hover use; the key's own tag keeps each media id distinct.
    const full = (key: string, n: number): CatalogueReact => ({ ...builtin(key, n), parts: partsOf(key, 1, ['idle', 'hover', 'center', 'around']) });
    const mediaOf = (key: string, part: ReactPartName) => `media-${key}@1/${part}`;

    it('queues low in wave order (stills, hovers, then center + around), each wave in the given key order', async () => {
      const t = setup({ concurrency: 1 });
      for (const [i, k] of ['a', 'b', 'c'].entries()) t.server.put(full(k, i + 1));
      await t.catalogue.sync();
      t.setOnline(false);
      t.catalogue.prefetch(['b', 'a', 'c']);
      await vi.waitFor(() => expect(t.events('react.queue_paused')).toHaveLength(1));
      t.setOnline(true);
      await t.catalogue.settled();
      expect(t.gets).toEqual([
        ...['b', 'a', 'c'].map((k) => mediaOf(k, 'idle')),
        ...['b', 'a', 'c'].map((k) => mediaOf(k, 'hover')),
        ...['b', 'a', 'c'].flatMap((k) => [mediaOf(k, 'center'), mediaOf(k, 'around')]),
      ]);
      for (const k of ['a', 'b', 'c']) expect(Object.values(localPaths(await t.stored(k))).every((p) => p !== null)).toBe(true);
    });

    it('skips a part that is on the device, a bundled part, an unknown key the server does not show, and a part the react lacks', async () => {
      const t = setup({ concurrency: 1, bundled: { 'like/idle': full('like', 1).parts.idle!.sha256 } });
      t.server.put(full('like', 1)); // after setup: it clears the fake media service
      t.server.put(builtin('fire', 2)); // idle + hover only
      await t.catalogue.sync();
      t.catalogue.want('like', 'hover');
      await t.catalogue.settled();
      t.gets.length = 0;
      t.catalogue.prefetch(['like', 'fire', 'ghost']);
      await t.catalogue.settled();
      // (like was wanted before, so it is fronted: the order is the wave test's business, not this one's)
      expect([...t.gets].sort()).toEqual([mediaOf('fire', 'idle'), mediaOf('fire', 'hover'), mediaOf('like', 'center'), mediaOf('like', 'around')].sort());
      expect((await t.stored('like'))!.parts.idle!.localPath).toBe('bundled:like/idle');
      expect(t.server.api.byKey).toHaveBeenCalledTimes(1); // ghost: looked up once, 404, not asked again
      t.catalogue.prefetch(['ghost']);
      await t.catalogue.settled();
      expect(t.server.api.byKey).toHaveBeenCalledTimes(1);
    });

    it('after the first sync, every part of every builtin is preloaded (low; stills, hovers, tap pairs, then long-press pairs); not custom or retired reacts', async () => {
      const t = setup({ concurrency: 1, preloadDelayMs: 0 });
      t.server.put({ ...builtin('a', 1), parts: partsOf('a', 1, ['idle', 'hover', 'center', 'around', 'effect', 'activate']) });
      t.server.put(full('b', 2));
      t.server.put({ ...full('gone', 3), deleted: true });
      t.server.put(custom('mine', 'me'));
      await t.catalogue.sync();
      await vi.waitFor(() => expect(t.events('react.prefetch')).toHaveLength(1));
      await t.catalogue.settled();
      expect(t.gets).toEqual([
        mediaOf('a', 'idle'), mediaOf('b', 'idle'), mediaOf('a', 'hover'), mediaOf('b', 'hover'),
        mediaOf('a', 'center'), mediaOf('a', 'around'), mediaOf('b', 'center'), mediaOf('b', 'around'),
        mediaOf('a', 'effect'), mediaOf('a', 'activate'),
      ]);
      expect(t.events('react.prefetch')).toEqual([{ level: 'debug', event: 'react.prefetch', reason: 'preload', keys: 2, queued: 10 }]);
      // A later sync that brings no change preloads nothing more.
      await t.catalogue.sync();
      await new Promise((r) => setTimeout(r, 20));
      expect(t.events('react.prefetch')).toHaveLength(1);
    });

    it('a later sync that brings a new or replaced builtin preloads its parts too', async () => {
      const t = setup({ concurrency: 1, preloadDelayMs: 0 });
      t.server.put(full('a', 1));
      await t.catalogue.sync();
      await vi.waitFor(() => expect(t.events('react.prefetch')).toHaveLength(1));
      await t.catalogue.settled();
      t.gets.length = 0;
      t.server.put(full('b', 2));
      await t.catalogue.sync();
      await vi.waitFor(() => expect(t.events('react.prefetch')).toHaveLength(2));
      await t.catalogue.settled();
      expect(t.gets).toEqual([mediaOf('b', 'idle'), mediaOf('b', 'hover'), mediaOf('b', 'center'), mediaOf('b', 'around')]);
      expect(t.events('react.prefetch')[1]).toMatchObject({ reason: 'preload', keys: 2, queued: 4 });
    });

    it('preloadAfterOnline: the first preload waits for online() (the getDifference ended), then starts at once', async () => {
      const t = setup({ concurrency: 1, preloadDelayMs: 0, preloadAfterOnline: true });
      t.server.put(full('a', 1));
      await t.catalogue.sync();
      await new Promise((r) => setTimeout(r, 20));
      expect(t.gets).toEqual([]);
      expect(t.events('react.prefetch')).toEqual([]);
      t.catalogue.online();
      await vi.waitFor(() => expect(t.events('react.prefetch')).toHaveLength(1));
      await t.catalogue.settled();
      expect(t.gets).toEqual([mediaOf('a', 'idle'), mediaOf('a', 'hover'), mediaOf('a', 'center'), mediaOf('a', 'around')]);
    });

    it('preloadAfterOnline: online() before the first sync lets that sync preload at once', async () => {
      const t = setup({ concurrency: 1, preloadDelayMs: 0, preloadAfterOnline: true });
      t.server.put(full('a', 1));
      t.catalogue.online();
      await t.catalogue.sync();
      await vi.waitFor(() => expect(t.events('react.prefetch')).toHaveLength(1));
    });

    it('the preload waits its delay after the first sync, and stop() before it queues nothing', async () => {
      const t = setup({ concurrency: 1, preloadDelayMs: 60 });
      t.server.put(full('a', 1));
      await t.catalogue.sync();
      await new Promise((r) => setTimeout(r, 20));
      expect(t.gets).toEqual([]);
      t.catalogue.stop();
      await new Promise((r) => setTimeout(r, 80));
      expect(t.gets).toEqual([]);
      expect(t.events('react.prefetch')).toEqual([]);
    });

    it('a part saved while the saved rows are not re-read yet is not queued again (no second save)', async () => {
      // The second save of a refresh window waits for the window's end to re-read the rows; a prefetch (or the preload) in that gap
      // must still see the part as saved.
      let asked = false;
      const t: ReturnType<typeof setup> = setup({ concurrency: 1, onEvent: (event, f) => {
        if (event !== 'react.part_saved' || f.key !== 'b' || asked) return;
        asked = true;
        setTimeout(() => t.catalogue.prefetch(['b']), 0);
      } });
      t.server.put(builtin('a', 1));
      t.server.put(builtin('b', 2));
      await t.catalogue.sync();
      t.catalogue.want('a', 'idle');
      await vi.waitFor(() => expect(t.events('react.part_saved')).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 20)); // a's re-read is done; its window is still open
      t.catalogue.want('b', 'idle');
      await vi.waitFor(() => expect(t.events('react.prefetch')).toHaveLength(1));
      await t.catalogue.settled();
      expect(t.seen.filter((e) => e.event === 'react.part_saved' && e.key === 'b').map((e) => e.part)).toEqual(['idle', 'hover']);
    });

    it('an unknown key is looked up, then its parts are queued low', async () => {
      const t = setup({ concurrency: 1 });
      t.server.put(builtin('theirs', 1));
      await t.catalogue.sync();
      t.server.put(custom('late', 'bob'));
      t.catalogue.prefetch(['late']);
      await t.catalogue.settled();
      expect(t.gets).toEqual([mediaOf('late', 'idle'), mediaOf('late', 'hover')]);
    });

    it('logs one react.prefetch (debug, and to the observer) with the keys asked and the parts queued', async () => {
      const t = setup();
      t.server.put(full('a', 1));
      t.server.put(builtin('b', 2));
      await t.catalogue.sync();
      t.catalogue.prefetch(['a', 'b']);
      await t.catalogue.settled();
      expect(t.events('react.prefetch')).toEqual([{ level: 'debug', event: 'react.prefetch', keys: 2, queued: 6 }]);
      expect(t.seen.filter((e) => e.event === 'react.prefetch')).toEqual([{ event: 'react.prefetch', keys: 2, queued: 6 }]);
    });

    it('a want() after a prefetch raises the same job to high: it is fetched before the other low ones', async () => {
      const t = setup({ concurrency: 1 });
      for (const [i, k] of ['a', 'b'].entries()) t.server.put(full(k, i + 1));
      await t.catalogue.sync();
      t.setOnline(false);
      t.catalogue.prefetch(['a', 'b']);
      await vi.waitFor(() => expect(t.events('react.queue_paused')).toHaveLength(1));
      t.catalogue.want('b', 'hover');
      await t.catalogue.settled();
      t.setOnline(true);
      await t.catalogue.settled();
      expect(t.gets[0]).toBe(mediaOf('b', 'hover'));
      expect(t.gets).toHaveLength(8); // nothing fetched twice
    });

    it('does nothing after stop() and with no parts dependency', async () => {
      const t = setup();
      t.server.put(full('a', 1));
      await t.catalogue.sync();
      t.catalogue.stop();
      t.catalogue.prefetch(['a']);
      await t.catalogue.settled();
      expect(t.gets).toEqual([]);
      const bare = createReactCatalogue({ user: 'me', api: t.server.api, store: sqliteStore(), log: { debug: () => undefined, info: () => undefined, warn: () => undefined } });
      await bare.sync();
      expect(() => bare.prefetch(['a'])).not.toThrow();
      await bare.settled();
    });
  });

  describe('periodic re-sync (every 2 h)', () => {
    it('re-syncs CATALOGUE_REFRESH_MS (x 0.9 to 1.1) after the last sync; any sync restarts the wait; stop() ends it', async () => {
      const t = setup({ refreshMs: 50, random: () => 0.5 });
      t.server.put(builtin('a', 1));
      expect(CATALOGUE_REFRESH_MS).toBe(2 * 60 * 60 * 1000);
      await t.catalogue.sync();
      expect(t.server.api.list).toHaveBeenCalledTimes(1);
      await new Promise((r) => setTimeout(r, 30));
      await t.catalogue.sync(); // a reconnect: the 50 ms start again from here
      await new Promise((r) => setTimeout(r, 30));
      expect(t.server.api.list).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(t.server.api.list).toHaveBeenCalledTimes(3));
      t.server.put(builtin('b', 2));
      await vi.waitFor(() => expect(t.server.api.list).toHaveBeenCalledTimes(4));
      await vi.waitFor(async () => expect(await t.stored('b')).toBeDefined());
      t.catalogue.stop();
      await new Promise((r) => setTimeout(r, 80));
      expect(t.server.api.list).toHaveBeenCalledTimes(4);
    });

    it('no timer before the first sync; offline when it is due: no request, it tries again one period later; a failed sync still re-arms', async () => {
      const t = setup({ refreshMs: 40, random: () => 0.5 });
      await new Promise((r) => setTimeout(r, 60));
      expect(t.server.api.list).not.toHaveBeenCalled();
      t.server.api.list.mockRejectedValueOnce(new Error('down'));
      await expect(t.catalogue.sync()).rejects.toThrow('down');
      t.setOnline(false);
      await new Promise((r) => setTimeout(r, 60));
      expect(t.server.api.list).toHaveBeenCalledTimes(1);
      t.setOnline(true);
      await vi.waitFor(() => expect(t.server.api.list).toHaveBeenCalledTimes(2));
      t.catalogue.stop();
    });
  });

  describe('saved parts redraw in batches', () => {
    afterEach(() => { vi.useRealTimers(); });

    it('onReady is heard at once for the first save, then at most once per 100 ms, with a trailing call so the last save is shown', async () => {
      vi.useFakeTimers();
      const t = setup();
      for (const [i, k] of ['a', 'b', 'c', 'd'].entries()) t.server.put(builtin(k, i + 1));
      await t.catalogue.sync();
      await t.catalogue.settled();
      const seen: (string | undefined)[][] = [];
      t.catalogue.onReady((rows) => seen.push(rows.map((r) => r.parts.idle?.localPath)));
      t.catalogue.want('a', 'idle');
      await vi.advanceTimersByTimeAsync(10);
      expect(seen).toHaveLength(1);
      t.catalogue.want('b', 'idle');
      await vi.advanceTimersByTimeAsync(10);
      t.catalogue.want('c', 'idle');
      await vi.advanceTimersByTimeAsync(10);
      expect(seen).toHaveLength(1); // b and c are saved but not drawn yet
      await vi.advanceTimersByTimeAsync(100);
      expect(seen).toHaveLength(2);
      expect(seen[1]!.filter((p) => p !== undefined)).toHaveLength(3);
      // The trailing read opened a window of its own; once that one passes quiet, the next save is heard at once.
      await vi.advanceTimersByTimeAsync(100);
      t.catalogue.want('d', 'idle');
      await vi.advanceTimersByTimeAsync(10);
      expect(seen).toHaveLength(3);
    });
  });
});
