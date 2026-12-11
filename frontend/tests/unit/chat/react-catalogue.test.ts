// v1/5 Task 3: the device's react catalogue (spec §6.5, ERD `reacts`) over a real SQLite store.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatalogueReact, ReactsApi } from '../../../src/chat/adapters/server/reacts-api';
import { createReactCatalogue, type ReactCatalogueDeps } from '../../../src/chat/application/reactions/react-catalogue';
import { openChatDatabase, type ChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { createLogger } from '../../../src/platform/logger';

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
    setReactStill: async (k, rev, path) => db.reactions.setReactStill(k, rev, path),
  };
}

const builtin = (key: string, n: number): CatalogueReact => ({
  reactKey: key, reactId: `00000000-0000-7000-8000-00000000000${n}`, name: key, ownerId: null, rev: 1, deleted: false,
  renderer: 'svg', staticPath: `reacts/${key}/1.svg`, animationPath: null, sha256: '0'.repeat(64), parts: {},
});
const custom = (key: string, owner: string, over: Partial<CatalogueReact> = {}): CatalogueReact => ({
  reactKey: key, reactId: `id-${key}-${over.rev ?? 1}`, name: key, ownerId: owner, rev: 1, deleted: false,
  renderer: 'png', staticPath: `media/still-${key}-${over.rev ?? 1}`, animationPath: null, sha256: 'a'.repeat(64), parts: {}, ...over,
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

function setup() {
  const server = fakeServer();
  const store = sqliteStore();
  const gate = new Map<string, () => void>();
  const download = vi.fn(async (r: CatalogueReact) => {
    // Held until the test releases it: "until ready the pill draws the placeholder".
    if (r.reactKey.startsWith('slow')) await new Promise<void>((resolve) => gate.set(r.reactKey, resolve));
    return `local/${r.reactKey}@${r.rev}`;
  });
  const catalogue = createReactCatalogue({ user: 'me', api: server.api, store, download, log });
  const stored = async (key: string) => (await store.reacts()).find((r) => r.reactKey === key);
  return { server, store, download, catalogue, stored, release: (key: string) => gate.get(key)?.() };
}

describe('react catalogue', () => {
  it('sync asks since the stored rev and stores the cursor with the rows', async () => {
    const t = setup();
    t.server.put(builtin('like', 1));
    t.server.put(custom('mine', 'me'));
    await t.catalogue.sync();
    expect(t.server.api.list).toHaveBeenLastCalledWith(0, []);
    expect(await t.store.reactsRev()).toBe(2);
    expect((await t.stored('like'))?.staticPath).toBe('reacts/like/1.svg'); // a builtin is bundled: no download
    expect((await t.stored('mine'))?.staticPath).toBe('local/mine@1');
    expect(t.download).toHaveBeenCalledTimes(1);
    await t.catalogue.sync();
    expect(t.server.api.list).toHaveBeenLastCalledWith(2, []);
  });

  it('unknown key → lookup then download, placeholder until ready', async () => {
    const t = setup();
    t.server.put(custom('slow-bob', 'bob'));
    const seen: (string | null | undefined)[] = [];
    t.catalogue.onReady((rows) => seen.push(rows.find((r) => r.reactKey === 'slow-bob')?.staticPath));
    t.catalogue.need('slow-bob');
    await vi.waitFor(() => expect(t.download).toHaveBeenCalledTimes(1));
    expect(t.server.api.byKey).toHaveBeenCalledWith('slow-bob');
    // Stored but not downloaded: the pill draws the placeholder (static_path NULL).
    expect((await t.stored('slow-bob'))?.staticPath).toBeNull();
    expect(seen.at(-1)).toBeNull();
    t.release('slow-bob');
    await t.catalogue.settled();
    expect((await t.stored('slow-bob'))?.staticPath).toBe('local/slow-bob@1');
    expect(seen.at(-1)).toBe('local/slow-bob@1');
    t.catalogue.need('slow-bob');
    await t.catalogue.settled();
    expect(t.server.api.byKey).toHaveBeenCalledTimes(1); // known and downloaded: nothing asked again
  });

  it('rev + 1 → static_path cleared and re-downloaded', async () => {
    const t = setup();
    t.server.put(custom('bobs', 'bob'));
    t.catalogue.need('bobs');
    await t.catalogue.settled();
    expect((await t.stored('bobs'))?.staticPath).toBe('local/bobs@1');
    // Bob replaces it: a sync asks about the other-owner keys it stores, and the new bytes are fetched.
    t.server.put(custom('bobs', 'bob', { rev: 2, sha256: 'b'.repeat(64) }));
    await t.catalogue.sync();
    expect(t.server.api.list).toHaveBeenLastCalledWith(0, ['bobs']);
    expect(t.download).toHaveBeenLastCalledWith(expect.objectContaining({ reactKey: 'bobs', rev: 2 }));
    expect(await t.stored('bobs')).toMatchObject({ rev: 2, staticPath: 'local/bobs@2', sha256: 'b'.repeat(64) });
  });

  it('deleted hides from picker list but still draws on old messages', async () => {
    const t = setup();
    t.server.put(custom('gone', 'me'));
    await t.catalogue.sync();
    t.server.put(custom('gone', 'me', { rev: 2, deleted: true }));
    await t.catalogue.sync();
    const row = await t.stored('gone');
    // Same bytes: the still stays and is not fetched again; the row says deleted (the picker leaves it out).
    expect(row).toMatchObject({ deleted: true, rev: 2, staticPath: 'local/gone@1' });
    expect(t.download).toHaveBeenCalledTimes(1);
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

  it('404 lookup → stays placeholder, asked again only after next sync', async () => {
    const t = setup();
    t.catalogue.need('hidden');
    await t.catalogue.settled();
    t.catalogue.need('hidden');
    await t.catalogue.settled();
    expect(t.server.api.byKey).toHaveBeenCalledTimes(1);
    expect(await t.stored('hidden')).toBeUndefined();
    await t.catalogue.sync();
    t.server.put(custom('hidden', 'bob'));
    t.catalogue.need('hidden');
    await t.catalogue.settled();
    expect(t.server.api.byKey).toHaveBeenCalledTimes(2);
    expect((await t.stored('hidden'))?.staticPath).toBe('local/hidden@1');
  });

  it('a failed download stays a placeholder and is tried again on the next need', async () => {
    const t = setup();
    t.server.put(custom('flaky', 'bob'));
    t.download.mockRejectedValueOnce(new Error('offline'));
    t.catalogue.need('flaky');
    await t.catalogue.settled();
    expect((await t.stored('flaky'))?.staticPath).toBeNull();
    t.catalogue.need('flaky');
    await t.catalogue.settled();
    expect((await t.stored('flaky'))?.staticPath).toBe('local/flaky@1');
  });
});
