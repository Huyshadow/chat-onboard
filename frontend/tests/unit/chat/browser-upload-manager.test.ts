import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashBlob, readBlobChunk } from '../../../src/chat/adapters/media/blob-chunks';
import { createBrowserUploadManager } from '../../../src/chat/adapters/media/browser-upload-manager';
import { planChunks } from '../../../src/chat/adapters/media/chunks';
import { createBrowserMediaClient, MediaError } from '../../../src/chat/adapters/media/media-api';
import { hashFile, readChunk } from '../../../src/chat/adapters/media/read-chunks';
import { uploadFile } from '../../../src/chat/adapters/media/uploader';
import { createLogger } from '../../../src/platform/logger';
import type { OutboxEntry } from '../../../src/chat/application/engine/persistence';
import { createFakeScheduler } from '../../helpers/fake-scheduler';
import { fakeZlM3 } from '../../helpers/fake-zl-m3';

const BASE = 'http://127.0.0.1:9000';
const MIB = 1024 * 1024;
let dir: string;
beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'df-bup-'));
});
afterEach(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

describe('blob chunks', () => {
  it('hashBlob matches hashFile', async () => {
    const bytes = randomBytes(9 * MIB + 3);
    const file = path.join(dir, 'a.bin');
    await fsp.writeFile(file, bytes);
    expect(await hashBlob(new Blob([bytes]), 4 * MIB)).toBe(await hashFile(file));
  });

  it('readBlobChunk matches readChunk for the last, short chunk', async () => {
    const bytes = randomBytes(1024 * 1024 + 5);
    const file = path.join(dir, 'a.bin');
    await fsp.writeFile(file, bytes);
    const range = planChunks(bytes.length).at(-1)!;
    const fromBlob = await readBlobChunk(new Blob([bytes]), range);
    const fromFile = await readChunk(file, range);
    expect(fromBlob.bytes.length).toBe(range.end - range.start);
    expect(Buffer.from(fromBlob.bytes).equals(fromFile.bytes)).toBe(true);
    expect(fromBlob.sha256).toBe(fromFile.sha256);
  });

  it('readBlobChunk throws when the blob is shorter than the range', async () => {
    await expect(readBlobChunk(new Blob([new Uint8Array(10)]), { index: 0, start: 0, end: 20 })).rejects.toThrow('file shrank while uploading');
  });
});

function setup(blobs: Map<string, Blob>) {
  const fake = fakeZlM3(1024);
  const outbox = new Map<string, OutboxEntry>();
  const uploaded: [string, string][] = [];
  const failed: string[] = [];
  const lines: string[] = [];
  const sched = createFakeScheduler();
  const engine = {
    outbox,
    uploaded: (id: string, mediaId: string) => { uploaded.push([id, mediaId]); return true; },
    uploadFailed: (id: string) => { failed.push(id); return true; },
    recordAttachmentHash: async (id: string, sha256: string) => { const attachment = outbox.get(id)?.attachment; if (attachment) attachment.sha256 = sha256; return true; },
  };
  // The bridge adds identity in production; the fake service wants it.
  const bridged: typeof fetch = (input, init) => fake.fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), 'X-Chat-User': 'bob', 'X-Chat-Device': 'web' } });
  const manager = createBrowserUploadManager({
    engine,
    resolveBlob: (source) => blobs.get(source) ?? null,
    log: createLogger([(l) => lines.push(l)]),
    isCurrent: () => true,
    progress: () => undefined,
    makeMedia: (opts) => createBrowserMediaClient({ ...opts, fetch: bridged }),
    upload: uploadFile,
    schedule: sched.schedule,
    now: () => 0,
  });
  const start = (item: OutboxEntry) => { outbox.set(item.clientMsgId, item); manager.startOne(BASE, item); };
  // Until the upload has an outcome: hashing runs on the thread pool, so a fixed number of ticks is not enough under load.
  const settle = () => vi.waitFor(() => { if (uploaded.length + failed.length === 0) throw new Error('upload still running'); }, { timeout: 5_000, interval: 5 });
  return { fake, start, uploaded, failed, settle, lines };
}

const entry = (id: string, source: string, size: number): OutboxEntry => ({
  clientMsgId: id,
  convId: 1,
  body: '',
  ts: Number(id),
  state: 'uploading',
  attachment: { source, name: 'a.bin', size, mime: 'application/octet-stream' },
});

describe('browser upload manager', () => {
  it('uploads a blob end to end', async () => {
    const bytes = randomBytes(3 * 1024 + 7);
    const t = setup(new Map([['blob-1', new Blob([bytes])]]));
    t.start(entry('1', 'blob-1', bytes.length));
    await t.settle();
    expect(t.failed).toEqual([]);
    expect(t.uploaded).toHaveLength(1);
    const [id, mediaId] = t.uploaded[0]!;
    expect(id).toBe('1');
    expect(Buffer.from(t.fake.uploads.get(mediaId)!.data!).equals(bytes)).toBe(true);
  });

  it('a missing blob fails as E_ATTACHMENT_UNREADABLE', async () => {
    const t = setup(new Map());
    t.start(entry('1', 'gone', 10));
    await t.settle();
    expect(t.uploaded).toEqual([]);
    expect(t.failed).toEqual(['1']);
    expect(t.lines.join('\n')).toContain('E_ATTACHMENT_UNREADABLE');
  });

  it('an ended session signs out once even when the failed outcome cannot be saved', async () => {
    const bytes = randomBytes(100);
    const outbox = new Map([['1', entry('1', 'blob-1', bytes.length)]]);
    const saves: string[] = [];
    const sessionEnded = vi.fn();
    const sched = createFakeScheduler();
    const manager = createBrowserUploadManager({
      engine: {
        outbox,
        uploaded: () => true,
        uploadFailed: (id) => { saves.push(id); return false; },
        recordAttachmentHash: async (id, sha256) => { outbox.get(id)!.attachment!.sha256 = sha256; return true; },
      },
      resolveBlob: (source) => (source === 'blob-1' ? new Blob([bytes]) : null),
      log: createLogger([() => undefined]),
      isCurrent: () => true,
      progress: () => undefined,
      makeMedia: () => ({ start: async () => { throw new MediaError('session_ended', 401); }, status: vi.fn(), putChunk: vi.fn(), complete: vi.fn() }),
      upload: uploadFile,
      schedule: sched.schedule,
      now: () => 0,
      sessionEnded,
    });
    manager.startOne(BASE, outbox.get('1')!);
    // The failed save schedules a retry of the same outcome: that attempt is over.
    await vi.waitFor(() => { expect(saves).toEqual(['1']); expect(sched.pending()).toBe(1); });
    expect(sessionEnded).toHaveBeenCalledTimes(1);
    // The retried save fails too, and does not sign out again.
    sched.runAll();
    await vi.waitFor(() => { expect(saves).toEqual(['1', '1']); expect(sched.pending()).toBe(1); });
    expect(sessionEnded).toHaveBeenCalledTimes(1);
  });
});
