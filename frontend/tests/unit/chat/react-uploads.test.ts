// v1/5 Task 4: the custom react upload lane (spec §6.5, ERD react_uploads) over a real SQLite store.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatalogueReact } from '../../../src/chat/application/reactions/react-catalogue';
import { createCustomReactClient } from '../../../src/chat/adapters/server/reacts-api';
import { checkReact, createReactUploads, isPngHead, MAX_REACT_BYTES as LANE_MAX, sniffReact, type CustomReactResult, type PickedReact, type ReactUploadsDeps } from '../../../src/chat/application/reactions/react-uploads';
import { openChatDatabase, type ChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { createLogger } from '../../../src/platform/logger';
import type { ReactUploadRecord } from '../../../src/shared/domain/chat-domain';
import { MAX_REACT_BYTES } from '../../../src/shared/domain/chat-domain';

const log = createLogger([]);
const cleanups: (() => void)[] = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const GIF = new TextEncoder().encode('GIF89a\x01\x00');
const SVG = new TextEncoder().encode('<svg xmlns="http');
const XML_SVG = new TextEncoder().encode('\ufeff  <?xml version=');
const LOTTIE = new TextEncoder().encode('{"v":"5.7.4","fr":30');
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]);

function openDb(file?: string, key = randomBytes(32)) {
  const dir = file ? null : mkdtempSync(join(tmpdir(), 'react-uploads-'));
  const path = file ?? join(dir!, 'chat.db');
  const db = openChatDatabase({ file: path, key, log });
  if (dir) cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { db, path, key };
}

function storeOf(db: ChatDatabase): ReactUploadsDeps['store'] {
  return {
    reactUploads: async () => db.reactions.reactUploads(),
    saveReactUpload: async (r) => db.reactions.saveReactUpload(r),
    deleteReactUpload: async (id) => db.reactions.deleteReactUpload(id),
    finishReactUpload: async (id, react) => db.reactions.finishReactUpload(id, react),
  };
}

const served = (key: string, rev = 1, over: Partial<CatalogueReact> = {}): CatalogueReact => ({
  reactKey: key, reactId: `id-${key}-${rev}`, name: 'Party', ownerId: 'me', rev, deleted: false, renderer: 'png',
  staticPath: '00000000-0000-4000-8000-000000000001'.replace(/^/, 'media/'), animationPath: null, sha256: 'a'.repeat(64), parts: {}, ...over,
});

function setup(db: ChatDatabase, answer: (req: { mediaId: string; replacesKey?: string }) => CustomReactResult = () => ({ status: 'ready', react: served('c1') })) {
  let n = 0;
  let clock = 1_000;
  const discarded: string[] = [];
  const deps = {
    store: storeOf(db),
    api: { custom: vi.fn(async (req: { mediaId: string; name: string; replacesKey?: string }) => answer(req)), remove: vi.fn(async () => undefined) },
    upload: vi.fn(async (row: ReactUploadRecord) => ({ mediaId: `media-of-${row.sha256.slice(0, 4)}` })),
    discard: vi.fn(async (row: ReactUploadRecord) => void discarded.push(row.filePath ?? '')),
    newId: () => `u${++n}`,
    now: () => (clock += 10),
    log,
  };
  return { deps, lane: createReactUploads(deps), discarded };
}

const picked = (over: Partial<PickedReact> = {}): PickedReact => ({ name: 'Party', filePath: '/kept/f1', size: 1_000, sha256: 'a'.repeat(64), head: SVG, ...over });

describe('react uploads', () => {
  it('uploading → processing → ready in one tx (reacts upserted, upload row gone)', async () => {
    const { db } = openDb();
    const seen: string[] = [];
    const t = setup(db);
    t.lane.onChange(({ uploads, ready }) => seen.push(ready ? `ready:${ready.reactKey}` : uploads.map((u) => u.status).join(',')));
    await t.lane.add(picked());
    await t.lane.settled();
    expect(seen).toEqual(['uploading', 'processing', 'ready:c1']);
    expect(t.deps.upload).toHaveBeenCalledTimes(1);
    expect(t.deps.api.custom).toHaveBeenCalledWith({ mediaId: 'media-of-aaaa', name: 'Party' });
    expect(db.reactions.reactUploads()).toEqual([]);
    expect(db.reactions.myReacts('me')).toEqual([expect.objectContaining({ reactKey: 'c1', rev: 1, ownerId: 'me', staticPath: served('c1').staticPath })]);
    expect(t.discarded).toEqual(['/kept/f1']);
  });

  it('the ready transaction is all or nothing: a failing react write keeps the upload row', async () => {
    const { db } = openDb();
    // A react the table refuses (renderer NOT NULL) makes the write throw inside the transaction.
    const t = setup(db, () => ({ status: 'ready', react: served('c1', 1, { renderer: null as unknown as string }) }));
    await t.lane.add(picked());
    await t.lane.settled();
    expect(db.reactions.reactUploads().map((u) => u.status)).toEqual(['processing']);
    expect(db.reactions.reacts().some((r) => r.reactKey === 'c1')).toBe(false);
  });

  it('rejected keeps row with error; dismiss deletes it', async () => {
    const { db } = openDb();
    const t = setup(db, () => ({ status: 'rejected', error: 'bad_format' }));
    const row = await t.lane.add(picked());
    await t.lane.settled();
    expect(db.reactions.reactUploads()).toEqual([expect.objectContaining({ uploadId: row.uploadId, status: 'rejected', error: 'bad_format' })]);
    await t.lane.dismiss(row.uploadId);
    expect(db.reactions.reactUploads()).toEqual([]);
    expect(t.discarded).toEqual(['/kept/f1']);
  });

  it('> 10 MB rejected locally as too_big; another type as bad_format; nothing uploaded', async () => {
    const { db } = openDb();
    const t = setup(db);
    await t.lane.add(picked({ size: MAX_REACT_BYTES + 1 }));
    await t.lane.add(picked({ filePath: '/kept/f2', head: JPEG }));
    await t.lane.settled();
    expect(t.deps.upload).not.toHaveBeenCalled();
    expect(t.deps.api.custom).not.toHaveBeenCalled();
    expect(db.reactions.reactUploads().map((u) => [u.status, u.error, u.filePath])).toEqual([['rejected', 'bad_format', null], ['rejected', 'too_big', null]]);
    expect(checkReact({ size: MAX_REACT_BYTES, head: LOTTIE })).toBeNull();
    expect(LANE_MAX).toBe(MAX_REACT_BYTES);
    // SVG or Lottie only (1 Dec): PNG and GIF are bad_format like any other type.
    expect([sniffReact(SVG), sniffReact(XML_SVG), sniffReact(LOTTIE), sniffReact(PNG), sniffReact(GIF), sniffReact(JPEG)])
      .toEqual(['svg', 'svg', 'lottie', null, null, null]);
    expect([isPngHead(PNG), isPngHead(SVG)]).toEqual([true, false]);
  });

  it('restart resumes uploading and re-posts processing', async () => {
    const { db, path, key } = openDb();
    db.reactions.saveReactUpload({ uploadId: 'a', name: 'A', filePath: '/kept/a', sha256: 'a'.repeat(64), replacesKey: null, status: 'uploading', error: null, createdAt: 1 });
    db.reactions.saveReactUpload({ uploadId: 'b', name: 'B', filePath: '/kept/b', sha256: 'b'.repeat(64), replacesKey: null, status: 'processing', error: null, createdAt: 2 });
    db.reactions.saveReactUpload({ uploadId: 'c', name: 'C', filePath: null, sha256: 'c'.repeat(64), replacesKey: null, status: 'rejected', error: 'too_big', createdAt: 3 });
    db.close();
    const reopened = openDb(path, key).db;
    cleanups.unshift(() => reopened.close());
    const t = setup(reopened, (req) => ({ status: 'ready', react: served(`k-${req.mediaId}`) }));
    await t.lane.resume();
    await t.lane.settled();
    // The upload resumes from the server's bitmap (a finished one answers at once); both rows are re-posted.
    expect(t.deps.upload.mock.calls.map(([r]) => r.uploadId).sort()).toEqual(['a', 'b']);
    expect(t.deps.api.custom).toHaveBeenCalledTimes(2);
    expect(reopened.reactions.reactUploads().map((u) => u.uploadId)).toEqual(['c']);
  });

  it('replace sends replaces_key and bumps rev', async () => {
    const { db } = openDb();
    db.reactions.upsertReacts([{ ...served('c1'), staticPath: 'media/old', animationPath: null, renderer: 'png', deleted: false }]);
    const t = setup(db, (req) => ({ status: 'ready', react: served(req.replacesKey!, 2, { sha256: 'b'.repeat(64), staticPath: 'media/00000000-0000-4000-8000-000000000002' }) }));
    await t.lane.add(picked({ replacesKey: 'c1', sha256: 'b'.repeat(64) }));
    await t.lane.settled();
    expect(t.deps.api.custom).toHaveBeenCalledWith(expect.objectContaining({ replacesKey: 'c1' }));
    expect(db.reactions.reacts().find((r) => r.reactKey === 'c1')).toMatchObject({ rev: 2, staticPath: 'media/00000000-0000-4000-8000-000000000002' });
  });

  it('list newest first (created_at)', async () => {
    const { db } = openDb();
    const t = setup(db, () => ({ status: 'rejected', error: 'bad_format' }));
    await t.lane.add(picked({ name: 'first' }));
    await t.lane.add(picked({ name: 'second', filePath: '/kept/f2' }));
    await t.lane.settled();
    expect((await t.lane.list()).map((u) => u.name)).toEqual(['second', 'first']);
  });

  it('a transport failure leaves the row for the next resume', async () => {
    const { db } = openDb();
    const t = setup(db);
    t.deps.upload.mockRejectedValueOnce(new Error('offline'));
    await t.lane.add(picked());
    await t.lane.settled();
    expect(db.reactions.reactUploads().map((u) => u.status)).toEqual(['uploading']);
    await t.lane.resume();
    await t.lane.settled();
    expect(db.reactions.reactUploads()).toEqual([]);
  });

  it.each([400, 403, 404])('persists a permanent HTTP %s refusal as dismissible', async (status) => {
    const { db } = openDb();
    const { deps } = setup(db);
    const fetch = vi.fn(async () => new Response(null, { status }));
    const api = createCustomReactClient({ base: '/api', user: 'me', device: 'test', fetch });
    const lane = createReactUploads({ ...deps, api });
    const row = await lane.add(picked({ replacesKey: 'gone' }));
    await lane.settled();
    await lane.resume();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await lane.list()).toEqual([expect.objectContaining({ uploadId: row.uploadId, status: 'rejected' })]);
    await lane.dismiss(row.uploadId);
    expect(await lane.list()).toEqual([]);
  });

  it('retries once when reconnect happens before the old upload fails', async () => {
    const { db } = openDb();
    const t = setup(db);
    let rejectUpload!: (error: Error) => void;
    t.deps.upload.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectUpload = reject; }));
    await t.lane.add(picked());
    const resumed = t.lane.resume();
    await new Promise<void>((resolve) => setImmediate(resolve));
    rejectUpload(new Error('lost the old connection'));
    await resumed;
    await t.lane.settled();
    expect(t.deps.upload).toHaveBeenCalledTimes(2);
    expect(await t.lane.list()).toEqual([]);
  });
});
