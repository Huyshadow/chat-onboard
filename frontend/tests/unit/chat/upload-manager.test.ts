import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Engine } from '../../../src/chat/adapters/server/engine';
import { MediaError } from '../../../src/chat/adapters/media/media-api';
import type { UploadOptions } from '../../../src/chat/adapters/media/uploader';
import { createUploadManager, MAX_UPLOAD_RETRIES, type UploadManagerDeps } from '../../../src/chat/adapters/media/upload-manager';
import { createLogger } from '../../../src/platform/logger';
import type { OutboxEntry } from '../../../src/chat/application/engine/persistence';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

const BASE = 'http://127.0.0.1:9000';
let dir: string;
let file: string;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'df-up-'));
  file = path.join(dir, 'a.bin');
  await fsp.writeFile(file, 'abcdef');
});
afterEach(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

const entry = (id: string, over: Partial<OutboxEntry['attachment'] & object> = {}): OutboxEntry => ({
  clientMsgId: id,
  convId: 1,
  body: '',
  ts: Number(id),
  state: 'uploading',
  attachment: { source: file, name: 'a.bin', size: 6, mime: 'application/octet-stream', ...over },
});

function setup(overrides: Partial<UploadManagerDeps> = {}) {
  const outbox = new Map<string, OutboxEntry>();
  const uploaded: [string, string][] = [];
  const failed: string[] = [];
  const progress: [string, number, number][] = [];
  const lines: string[] = [];
  const sched = createFakeScheduler();
  const saves = vi.fn();
  let clock = 0;
  const engine = {
    outbox,
    uploaded: (id: string, mediaId: string) => { uploaded.push([id, mediaId]); return true; },
    uploadFailed: (id: string) => { failed.push(id); return true; },
    recordAttachmentHash: async (id: string, sha256: string) => { const attachment = outbox.get(id)?.attachment; if (attachment) attachment.sha256 = sha256; saves(); return true; },
  } as unknown as Engine;
  const upload = vi.fn<(o: UploadOptions) => Promise<{ mediaId: string }>>(async () => ({ mediaId: 'm-1' }));
  const manager = createUploadManager({
    user: 'bob',
    device: 'pc',
    engine,
    resolveSource: (source) => source,
    log: createLogger([(l) => lines.push(l)]),
    isCurrent: () => true,
    progress: (id, done, total) => progress.push([id, done, total]),
    makeMedia: () => ({}) as never,
    upload,
    hash: async () => sha('abcdef'),
    statFile: (f) => fsp.stat(f),
    schedule: sched.schedule,
    now: () => clock,
    ...overrides,
  });
  const startOne = manager.startOne.bind(manager);
  manager.startOne = (base, item) => { if (!outbox.has(item.clientMsgId)) outbox.set(item.clientMsgId, item); startOne(base, item); };
  /**
   * Lets queued promise callbacks run. Only for after the last file read is done: what follows it is promise work,
   * which a few turns of the loop drain. Waiting on real I/O uses `vi.waitFor` on the outcome instead.
   */
  const drain = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  /** An attempt that ends without an outcome leaves a retry scheduled; one that gives up leaves a failure. */
  const attemptOver = () => vi.waitFor(() => expect(sched.pending() === 1 || failed.length > 0).toBe(true));
  return { manager, outbox, uploaded, failed, progress, upload, sched, saves, drain, attemptOver, setClock: (t: number) => (clock = t), lines };
}

describe('upload manager', () => {
  it('does not record a hash or start HTTP after its session is invalidated during hashing', async () => {
    let current = true;
    let finish!: (value: string) => void;
    const t = setup({ isCurrent: () => current, hash: () => new Promise((resolve) => { finish = resolve; }) });
    t.manager.startOne(BASE, entry('1'));
    await vi.waitFor(() => expect(finish).toBeDefined());
    current = false;
    finish(sha('abcdef'));
    // The stale session's hash save is refused, so the attempt ends with a retry scheduled.
    await vi.waitFor(() => expect(t.sched.pending()).toBe(1));
    expect(t.saves).not.toHaveBeenCalled();
    expect(t.upload).not.toHaveBeenCalled();
  });

  it('permanently stops without waiting for an uncooperative upload', async () => {
    const t = setup();
    let finish!: (value: { mediaId: string }) => void;
    let signal!: AbortSignal;
    t.upload.mockImplementation((opts) => { signal = opts.signal!; return new Promise((resolve) => { finish = resolve; }); });
    t.manager.startOne(BASE, entry('1'));
    await vi.waitFor(() => expect(t.upload).toHaveBeenCalledOnce());
    t.manager.stop();
    expect(signal.aborted).toBe(true);
    t.manager.kick(BASE);
    finish({ mediaId: 'late' });
    await t.upload.mock.results[0]!.value;
    await t.drain();
    expect(t.uploaded).toEqual([]);
    expect(t.upload).toHaveBeenCalledOnce();
  });

  it('never uploads when saving the first hash fails', async () => {
    const outbox = new Map([['1', entry('1')]]);
    const t = setup({ engine: { outbox, recordAttachmentHash: async () => false, uploaded: () => false, uploadFailed: () => false } });
    t.manager.kick(BASE);
    // The refused save ends the attempt with a retry of the save scheduled.
    await vi.waitFor(() => expect(t.sched.pending()).toBe(1));
    expect(t.upload).not.toHaveBeenCalled();
  });
  it('hands the uploader a reader that returns exactly the requested slice of the file with its hash', async () => {
    const t = setup();
    t.upload.mockImplementationOnce(async (o) => {
      const chunk = await o.read({ index: 0, start: 1, end: 4 });
      expect(chunk.bytes.toString()).toBe('bcd');
      expect(chunk.sha256).toBe(sha('bcd'));
      return { mediaId: 'm-9' };
    });
    const pending = entry('1');
    t.outbox.set('1', pending);
    t.manager.startOne(BASE, pending);
    // Reading a real file completes on the I/O pool, independently of event-loop turns.
    await vi.waitFor(() => expect(t.uploaded).toEqual([['1', 'm-9']]));
  });

  it('records the file hash on the first attempt and saves the outbox', async () => {
    const t = setup();
    const e = entry('1');
    t.outbox.set('1', e);
    t.manager.startOne(BASE, e);
    await vi.waitFor(() => expect(t.uploaded).toEqual([['1', 'm-1']]));
    expect(t.outbox.get('1')!.attachment!.sha256).toBe(sha('abcdef'));
    expect(t.saves).toHaveBeenCalledTimes(1);
  });

  it('fails the message as unreadable when the file cannot be hashed, without uploading', async () => {
    const t = setup({
      hash: () => Promise.reject(new Error('EIO')),
    });
    t.manager.startOne(BASE, entry('1'));
    await vi.waitFor(() => expect(t.failed).toEqual(['1']));
    expect(t.upload).not.toHaveBeenCalled();
    expect(t.lines.some((l) => l.includes('E_ATTACHMENT_UNREADABLE'))).toBe(true);
  });

  it('fails the message when the file is gone or its size changed', async () => {
    const t = setup();
    t.manager.startOne(BASE, entry('1', { size: 7 }));
    t.manager.startOne(BASE, entry('2', { source: path.join(dir, 'missing') }));
    await vi.waitFor(() => expect([...t.failed].sort()).toEqual(['1', '2']));
  });

  it('refuses a file whose hash no longer matches the one recorded', async () => {
    const t = setup();
    t.manager.startOne(BASE, entry('1', { sha256: sha('other') }));
    await vi.waitFor(() => expect(t.failed).toEqual(['1']));
    expect(t.upload).not.toHaveBeenCalled();
  });

  it('retries an unreachable media service on a schedule, then gives up after the budget', async () => {
    const t = setup();
    t.upload.mockRejectedValue(new MediaError('unavailable', null));
    t.outbox.set('1', entry('1'));
    t.manager.kick(BASE);
    await t.attemptOver();
    for (let i = 0; i < MAX_UPLOAD_RETRIES; i++) {
      expect(t.failed).toEqual([]);
      expect(t.sched.pending()).toBe(1);
      t.sched.runAll();
      await t.attemptOver();
    }
    expect(t.upload).toHaveBeenCalledTimes(MAX_UPLOAD_RETRIES + 1);
    expect(t.failed).toEqual(['1']);
    expect(t.sched.pending()).toBe(0);
  });

  it('resetAttempts gives a retried entry a fresh budget', async () => {
    const t = setup();
    t.upload.mockRejectedValue(new MediaError('unavailable', null));
    t.outbox.set('1', entry('1'));
    t.manager.kick(BASE);
    await t.attemptOver();
    for (let i = 0; i < MAX_UPLOAD_RETRIES - 3; i++) {
      t.sched.runAll();
      await t.attemptOver();
    }
    t.manager.resetAttempts('1');
    for (let i = 0; i < MAX_UPLOAD_RETRIES - 3; i++) {
      t.sched.runAll();
      await t.attemptOver();
    }
    expect(t.upload).toHaveBeenCalledTimes(2 * (MAX_UPLOAD_RETRIES - 3) + 1);
    expect(t.failed).toEqual([]);
    expect(t.sched.pending()).toBe(1);
  });

  it('does not retry a refusal that will not get better', async () => {
    const t = setup();
    t.upload.mockRejectedValue(new MediaError('too_large', 413));
    t.manager.startOne(BASE, entry('1'));
    await vi.waitFor(() => expect(t.failed).toEqual(['1']));
    expect(t.sched.pending()).toBe(0);
  });

  it('starts an entry only once while it runs', async () => {
    const t = setup();
    let release!: () => void;
    t.upload.mockImplementationOnce(() => new Promise((r) => (release = () => r({ mediaId: 'm-1' }))));
    t.manager.startOne(BASE, entry('1'));
    await vi.waitFor(() => expect(release).toBeDefined());
    // The second start is turned away at once: the first already holds the entry.
    t.manager.startOne(BASE, entry('1'));
    expect(t.upload).toHaveBeenCalledTimes(1);
    release();
    await vi.waitFor(() => expect(t.uploaded).toEqual([['1', 'm-1']]));
    expect(t.upload).toHaveBeenCalledTimes(1);
  });

  it('abort stops a running upload from reporting and cancels waiting retries', async () => {
    const t = setup();
    let signal!: AbortSignal;
    t.upload.mockImplementationOnce((o) => {
      signal = o.signal!;
      return new Promise((_, reject) => o.signal!.addEventListener('abort', () => reject(new Error('aborted'))));
    });
    t.manager.startOne(BASE, entry('1'));
    await vi.waitFor(() => expect(signal).toBeDefined());
    t.manager.abort();
    await expect(t.upload.mock.results[0]!.value).rejects.toThrow('aborted');
    await t.drain();
    expect(signal.aborted).toBe(true);
    expect(t.failed).toEqual([]);
    expect(t.uploaded).toEqual([]);
  });

  it('failAll fails every uploading entry and leaves pending ones alone', () => {
    const t = setup();
    t.outbox.set('1', entry('1'));
    t.outbox.set('2', { ...entry('2'), state: 'pending' });
    t.manager.failAll();
    expect(t.failed).toEqual(['1']);
  });

  it('throttles progress to one report per interval, but always reports completion', async () => {
    const t = setup();
    t.upload.mockImplementationOnce(async (o) => {
      t.setClock(1_000);
      o.onProgress?.(1, 10);
      t.setClock(1_010);
      o.onProgress?.(2, 10);
      t.setClock(1_200);
      o.onProgress?.(3, 10);
      t.setClock(1_201);
      o.onProgress?.(10, 10);
      return { mediaId: 'm-1' };
    });
    t.manager.startOne(BASE, entry('1'));
    await vi.waitFor(() => expect(t.uploaded).toEqual([['1', 'm-1']]));
    expect(t.progress).toEqual([
      ['1', 1, 10],
      ['1', 3, 10],
      ['1', 10, 10],
    ]);
  });

  it('a manager whose session was replaced starts nothing', async () => {
    const t = setup({ isCurrent: () => false });
    t.outbox.set('1', entry('1'));
    t.manager.kick(BASE);
    t.manager.startOne(BASE, entry('2'));
    // A replaced session turns both away before any file is read.
    await t.drain();
    expect(t.upload).not.toHaveBeenCalled();
  });
});
