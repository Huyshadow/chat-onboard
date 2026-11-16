import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CHUNK_SIZE, decodeBitmap, encodeBitmap, missingChunks, planChunks } from '../../../src/chat/adapters/media/chunks';
import { hashFile, readChunk } from '../../../src/chat/adapters/media/read-chunks';
import { uploadFile, type MediaApi } from '../../../src/chat/adapters/media/uploader';
import { MediaError } from '../../../src/chat/adapters/media/media-api';
import { parseRange } from '../../../src/main/adapters/media/range';
import { inlineKind, MAX_UPLOAD_BYTES } from '../../../src/shared/media';

describe('chunk plan', () => {
  it('splits a file into fixed chunks with a short last one', () => {
    expect(planChunks(CHUNK_SIZE * 2 + 10)).toEqual([
      { index: 0, start: 0, end: CHUNK_SIZE },
      { index: 1, start: CHUNK_SIZE, end: CHUNK_SIZE * 2 },
      { index: 2, start: CHUNK_SIZE * 2, end: CHUNK_SIZE * 2 + 10 },
    ]);
    expect(planChunks(CHUNK_SIZE)).toHaveLength(1);
    expect(planChunks(0)).toEqual([]);
  });

  it('round-trips a resume bitmap and lists only the missing chunks', () => {
    const have = new Set([0, 2, 9]);
    const bitmap = encodeBitmap(have, 12);
    expect(decodeBitmap(bitmap, 12)).toEqual(have);
    expect(missingChunks(bitmap, 12)).toEqual([1, 3, 4, 5, 6, 7, 8, 10, 11]);
  });

  it('reads bitmaps without Buffer, leniently like Buffer did', () => {
    const real = globalThis.Buffer;
    globalThis.Buffer = undefined as unknown as typeof Buffer;
    try {
      const bitmap = encodeBitmap(new Set([0, 2, 9]), 12);
      expect(bitmap).toBe('BQI=');
      expect(missingChunks(bitmap, 12)).toEqual([1, 3, 4, 5, 6, 7, 8, 10, 11]);
      expect([...decodeBitmap('BQI', 12)]).toEqual([0, 2, 9]); // no padding
      expect([...decodeBitmap('_w', 8)]).toEqual([0, 1, 2, 3, 4, 5, 6, 7]); // url-safe alphabet
      expect([...decodeBitmap('B Q!I=', 12)]).toEqual([0, 2, 9]); // stray characters are skipped
      expect([...decodeBitmap('', 4)]).toEqual([]); // short: the rest is missing
      expect(missingChunks('!!', 3)).toEqual([0, 1, 2]);
    } finally {
      globalThis.Buffer = real;
    }
  });
});

describe('reading and hashing', () => {
  it('reads exact chunk bytes and hashes the whole file in one streaming pass', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'df-media-'));
    const file = path.join(dir, 'clip.bin');
    const bytes = Buffer.alloc(CHUNK_SIZE + 7, 3);
    bytes[CHUNK_SIZE] = 9;
    await fsp.writeFile(file, bytes);
    expect(await hashFile(file)).toBe(createHash('sha256').update(bytes).digest('hex'));
    const second = await readChunk(file, planChunks(bytes.length)[1]!);
    expect(second.bytes.length).toBe(7);
    expect(second.bytes[0]).toBe(9);
    expect(second.sha256).toBe(createHash('sha256').update(bytes.subarray(CHUNK_SIZE)).digest('hex'));
  });
});

function fakeApi(opts: { stored?: number[]; failOnce?: number[] } = {}) {
  const put: number[] = [];
  const failed = new Set(opts.failOnce ?? []);
  let inFlight = 0;
  let peak = 0;
  const api: MediaApi = {
    start: vi.fn(async () => ({ mediaId: 'm1', chunkSize: CHUNK_SIZE })),
    status: vi.fn(async () => ({ stored: encodeBitmap(new Set(opts.stored ?? []), 5) })),
    putChunk: vi.fn(async (_id, index) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      if (failed.delete(index)) throw new Error('503');
      put.push(index);
    }),
    complete: vi.fn(async () => ({ mediaId: 'm1' })),
  };
  return { api, put, peak: () => peak };
}

describe('uploadFile', () => {
  const file = { size: CHUNK_SIZE * 4 + 1, sha256: 'f'.repeat(64), mime: 'video/mp4', name: 'clip.mp4' };
  const read = async (c: { index: number }) => ({ bytes: Buffer.from([c.index]), sha256: String(c.index) });

  it('sends every chunk with at most 3 in flight, then completes', async () => {
    const f = fakeApi();
    const progress: number[] = [];
    await uploadFile({ file, api: f.api, read, onProgress: (done) => progress.push(done), delay: async () => undefined });
    expect([...f.put].sort()).toEqual([0, 1, 2, 3, 4]);
    expect(f.peak()).toBeLessThanOrEqual(3);
    expect(progress.at(-1)).toBe(5);
    expect(f.api.complete).toHaveBeenCalledWith('m1');
  });

  it('resumes: only chunks the server lacks are sent', async () => {
    const f = fakeApi({ stored: [0, 1, 3] });
    await uploadFile({ file, api: f.api, read, delay: async () => undefined });
    expect([...f.put].sort()).toEqual([2, 4]);
  });

  it('retries one failed chunk with backoff instead of restarting the file', async () => {
    const f = fakeApi({ failOnce: [2] });
    const delay = vi.fn(async () => undefined);
    await uploadFile({ file, api: f.api, read, delay });
    expect(f.put.filter((i) => i === 2)).toHaveLength(1);
    expect(delay).toHaveBeenCalledTimes(1);
  });

  it('gives up after the retry budget and does not call complete', async () => {
    const f = fakeApi({ failOnce: [1] });
    f.api.putChunk = vi.fn(async () => {
      throw new Error('503');
    });
    await expect(uploadFile({ file, api: f.api, read, delay: async () => undefined, maxAttempts: 2 })).rejects.toThrow();
    expect(f.api.complete).not.toHaveBeenCalled();
  });

  it('stops between chunks when aborted', async () => {
    const f = fakeApi();
    const controller = new AbortController();
    controller.abort();
    await expect(uploadFile({ file, api: f.api, read, delay: async () => undefined, signal: controller.signal })).rejects.toThrow(/abort/i);
    expect(f.put).toEqual([]);
  });
});

describe('uploadFile: backoff (C12)', () => {
  const file = { size: CHUNK_SIZE * 4 + 1, sha256: 'f'.repeat(64), mime: 'video/mp4', name: 'clip.mp4' };

  it('a chunk waiting out its backoff does not go again once another chunk failed for good', async () => {
    const f = fakeApi();
    const reads: number[] = [];
    let release!: () => void;
    const delay = () => new Promise<void>((r) => (release = r));
    f.api.putChunk = vi.fn(async (_id: string, index: number) => {
      if (index === 0) throw new MediaError('unavailable', 503);
      if (index === 1) {
        await new Promise((r) => setTimeout(r, 5));
        throw new MediaError('not_found', 404);
      }
    });
    const read = async (c: { index: number }) => (reads.push(c.index), { bytes: Buffer.from([c.index]), sha256: String(c.index) });
    const done = uploadFile({ file, api: f.api, read, delay, concurrency: 2 }).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 20));
    release();
    expect(await done).toBeInstanceOf(MediaError);
    expect(reads.filter((i) => i === 0)).toHaveLength(1);
  });

  it('an abort cuts the default backoff short', async () => {
    const f = fakeApi();
    f.api.putChunk = vi.fn(async () => {
      throw new MediaError('unavailable', 503);
    });
    const controller = new AbortController();
    const started = Date.now();
    const done = uploadFile({ file, api: f.api, read: async (c) => ({ bytes: Buffer.from([c.index]), sha256: String(c.index) }), signal: controller.signal }).catch((e: unknown) => e);
    setTimeout(() => controller.abort(), 20);
    expect(await done).toBeInstanceOf(Error);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe('uploadFile: abort listeners (final review #7)', () => {
  it('a backoff that runs its course takes its abort listener with it', async () => {
    const file = { size: CHUNK_SIZE * 4 + 1, sha256: 'f'.repeat(64), mime: 'video/mp4', name: 'clip.mp4' };
    const f = fakeApi();
    let failures = 12;
    f.api.putChunk = vi.fn(async () => {
      if (failures-- > 0) throw new MediaError('unavailable', 503);
    });
    const controller = new AbortController();
    const added = vi.spyOn(controller.signal, 'addEventListener');
    const removed = vi.spyOn(controller.signal, 'removeEventListener');
    vi.useFakeTimers();
    try {
      const done = uploadFile({ file, api: f.api, read: async (c) => ({ bytes: Buffer.from([c.index]), sha256: String(c.index) }), signal: controller.signal, maxAttempts: 10 });
      await vi.runAllTimersAsync();
      await done;
    } finally {
      vi.useRealTimers();
    }
    expect(added.mock.calls.length).toBeGreaterThan(0);
    expect(removed.mock.calls.length).toBe(added.mock.calls.length);
  });
});

describe('parseRange', () => {
  it.each([
    [undefined, { start: 0, end: 999, partial: false }],
    ['bytes=0-99', { start: 0, end: 99, partial: true }],
    ['bytes=900-', { start: 900, end: 999, partial: true }],
    ['bytes=-100', { start: 900, end: 999, partial: true }],
    ['bytes=900-5000', { start: 900, end: 999, partial: true }],
  ])('%s → %j', (header, expected) => {
    expect(parseRange(header, 1000)).toEqual(expected);
  });

  it.each(['bytes=1000-', 'bytes=50-10', 'bytes=0-1,5-9', 'items=0-1', 'bytes=-0', 'bytes=abc'])('refuses %s as unsatisfiable', (header) => {
    expect(parseRange(header, 1000)).toBe('unsatisfiable');
  });
});

describe('inline media allowlist', () => {
  it.each([
    ['image/png', 'image'],
    ['image/jpeg', 'image'],
    ['video/mp4', 'video'],
    ['video/webm', 'video'],
    ['image/svg+xml', null],
    ['text/html', null],
    ['application/pdf', null],
    ['VIDEO/MP4', 'video'],
    ['video/mp4; codecs="avc1"', 'video'],
  ])('%s → %s', (mime, kind) => {
    expect(inlineKind(mime)).toBe(kind);
  });

  it('caps uploads at 200 MB', () => {
    expect(MAX_UPLOAD_BYTES).toBe(200 * 1024 * 1024);
  });
});

describe('uploadFile: a failure stops the other workers', () => {
  it('sends nothing more once a chunk failed for good, and reports only after in-flight chunks settle', async () => {
    const puts: number[] = [];
    let rejected = false;
    const api: MediaApi = {
      start: async () => ({ mediaId: 'm1', chunkSize: 10 }),
      status: async () => ({ stored: encodeBitmap(new Set(), 20) }),
      putChunk: async (_id, index) => {
        if (rejected) throw new Error(`chunk ${index} sent after the caller was told the upload failed`);
        await new Promise((r) => setTimeout(r, index === 0 ? 1 : 5));
        puts.push(index);
        if (index === 0) throw new MediaError('not_found', 404);
      },
      complete: async () => ({ mediaId: 'm1' }),
    };
    const read = async () => ({ bytes: Buffer.alloc(10), sha256: 'x' });
    const err = await uploadFile({ file: { size: 200, sha256: 'x', mime: 'image/png', name: 'a' }, api, read, delay: async () => undefined }).catch((e: unknown) => e);
    rejected = true;
    expect(err).toMatchObject({ kind: 'not_found' });
    expect(puts.sort((a, b) => a - b)).toEqual([0, 1, 2]);
    await new Promise((r) => setTimeout(r, 30));
    expect(puts).toHaveLength(3);
  });
});
