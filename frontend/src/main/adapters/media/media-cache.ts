import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import { CHUNK_SIZE, planChunks } from '../../../chat/adapters/media/chunks';
import type { Logger } from '../../../platform/logger';
import { SHA256_PATTERN } from '../../../shared/limits';

export const MEDIA_CACHE_CAP_BYTES = 1024 * 1024 * 1024;

export interface CachedFile {
  sha256: string;
  size: number;
}

export interface MediaCacheOptions {
  /** userData/chat/<identity>/media: one cache per identity, so one user's files are never another's. */
  dir: string;
  log: Logger;
  capBytes?: number;
  chunkSize?: number;
  now?: () => number;
}

export interface MediaCache {
  /**
   * Bytes [start, end] (inclusive) as a stream that fetches each missing chunk only when the reader
   * gets to it: a <video> asking for `bytes=0-` of a 200 MiB file starts playing after one chunk.
   * The first chunk is fetched before this resolves, so a failure is still a status code, not a broken body.
   */
  stream(file: CachedFile, start: number, end: number, fetchRange: FetchRange): Promise<ReadableStream<Uint8Array>>;
  /** The whole file, fetched in full and verified, handed to `use` while the cache holds it (no eviction meanwhile). */
  withFile<T>(file: CachedFile, fetchRange: FetchRange, use: (path: string) => Promise<T>): Promise<T>;
  /** After sign-out: every later call fails, so a request still in flight cannot re-create the folder. */
  dispose(): void;
}

/** [start, end) of the file from the server. */
export type FetchRange = (start: number, end: number) => Promise<Buffer>;

interface Entry {
  file: CachedFile;
  have: Set<number>;
  count: number;
  lastUse: number;
  verified: boolean;
  /** Readers currently streaming from it: never evicted from under them. */
  readers: number;
  /** Evicted or replaced: a fetch still in flight for it must not write into whatever file has its name now. */
  dropped: boolean;
}

const SHA = SHA256_PATTERN;

export function createMediaCache(opts: MediaCacheOptions): MediaCache {
  const capBytes = opts.capBytes ?? MEDIA_CACHE_CAP_BYTES;
  const chunkSize = opts.chunkSize ?? CHUNK_SIZE;
  const now = opts.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const inflight = new Map<string, Promise<void>>();
  // Two first requests for one file would both create (truncate) it, the second wiping the first's chunk.
  const opening = new Map<string, Promise<Entry>>();
  // Bitmap writes for one file go one at a time, so an older snapshot never lands after a newer one.
  const bitmapWrites = new Map<string, Promise<void>>();
  let loaded: Promise<void> | null = null;
  let disposed = false;

  const bin = (sha: string) => path.join(opts.dir, `${sha}.bin`);
  const bitmapFile = (sha: string) => path.join(opts.dir, `${sha}.bitmap`);

  function load(): Promise<void> {
    loaded ??= (async () => {
      await fsp.mkdir(opts.dir, { recursive: true, mode: 0o700 });
      for (const name of await fsp.readdir(opts.dir)) {
        const match = /^([0-9a-f]{64})\.bitmap$/.exec(name);
        if (!match) continue;
        try {
          const raw = JSON.parse(await fsp.readFile(path.join(opts.dir, name), 'utf8')) as { size: number; have: number[]; verified: boolean };
          const st = await fsp.stat(bin(match[1]!));
          if (st.size !== raw.size) throw new Error('size');
          const count = planChunks(raw.size, chunkSize).length;
          entries.set(match[1]!, {
            file: { sha256: match[1]!, size: raw.size },
            have: new Set(raw.have.filter((i) => Number.isInteger(i) && i >= 0 && i < count)),
            count,
            lastUse: st.mtimeMs,
            verified: raw.verified === true,
            readers: 0,
            dropped: false,
          });
        } catch {
          await drop(match[1]!);
        }
      }
    })();
    return loaded;
  }

  async function drop(sha: string) {
    const e = entries.get(sha);
    if (e) e.dropped = true;
    entries.delete(sha);
    await Promise.all([fsp.rm(bin(sha), { force: true }), fsp.rm(bitmapFile(sha), { force: true })]);
  }

  function open(file: CachedFile): Promise<Entry> {
    if (disposed) return Promise.reject(new Error('media cache disposed'));
    let p = opening.get(file.sha256);
    if (!p) {
      p = openOnce(file).finally(() => opening.delete(file.sha256));
      opening.set(file.sha256, p);
    }
    return p;
  }

  async function openOnce(file: CachedFile): Promise<Entry> {
    if (!SHA.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size <= 0) throw new Error('bad cache key');
    await load();
    let e = entries.get(file.sha256);
    if (e && e.file.size !== file.size) {
      await drop(file.sha256);
      e = undefined;
    }
    if (!e) {
      const handle = await fsp.open(bin(file.sha256), 'w', 0o600);
      // Sparse: chunks land at their offsets in whatever order playback asks for them.
      await handle.truncate(file.size);
      await handle.close();
      e = { file, have: new Set(), count: planChunks(file.size, chunkSize).length, lastUse: now(), verified: false, readers: 0, dropped: false };
      entries.set(file.sha256, e);
      await saveBitmap(e);
    }
    e.lastUse = now();
    return e;
  }

  function saveBitmap(e: Entry): Promise<void> {
    if (e.dropped || disposed) return Promise.resolve();
    const sha = e.file.sha256;
    const body = JSON.stringify({ size: e.file.size, have: [...e.have], verified: e.verified });
    const next = (bitmapWrites.get(sha) ?? Promise.resolve()).then(async () => {
      const tmp = `${bitmapFile(sha)}.tmp`;
      await fsp.writeFile(tmp, body, { mode: 0o600 });
      await fsp.rename(tmp, bitmapFile(sha));
    });
    bitmapWrites.set(sha, next.catch(() => undefined));
    return next;
  }

  /** One fetch per chunk however many requests want it: a seek and the element's own read-ahead often overlap. */
  function ensureChunk(e: Entry, index: number, fetchRange: FetchRange): Promise<void> {
    if (e.have.has(index)) return Promise.resolve();
    const key = `${e.file.sha256}:${index}`;
    let p = inflight.get(key);
    if (!p) {
      p = (async () => {
        const start = index * chunkSize;
        const end = Math.min(e.file.size, start + chunkSize);
        const bytes = await fetchRange(start, end);
        if (bytes.length !== end - start) throw new Error('short chunk');
        if (e.dropped || disposed) throw new Error('media cache entry dropped');
        const handle = await fsp.open(bin(e.file.sha256), 'r+');
        try {
          await handle.write(bytes, 0, bytes.length, start);
        } finally {
          await handle.close();
        }
        // Bytes first, then the bit: a crash between the two costs a refetch, never a bit for missing bytes.
        e.have.add(index);
        await saveBitmap(e);
      })().finally(() => inflight.delete(key));
      inflight.set(key, p);
    }
    return p;
  }

  /** Once every chunk is here, the whole file must hash to the sha256 the server recorded, or it all goes. */
  const verifying = new Map<Entry, Promise<void>>();

  function verifyIfComplete(e: Entry): Promise<void> {
    if (e.verified || e.have.size < e.count) return Promise.resolve();
    let p = verifying.get(e);
    if (!p) {
      p = verifyNow(e).finally(() => verifying.delete(e));
      verifying.set(e, p);
    }
    return p;
  }

  async function verifyNow(e: Entry): Promise<void> {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(bin(e.file.sha256))) hash.update(chunk as Buffer);
    if (hash.digest('hex') === e.file.sha256) {
      e.verified = true;
      await saveBitmap(e);
      return;
    }
    opts.log.warn('media.cache_hash_mismatch', { sha256: e.file.sha256 });
    e.have.clear();
    await saveBitmap(e);
    throw new Error('cached file failed its hash');
  }

  async function evict(keep: string) {
    let total = 0;
    for (const e of entries.values()) total += e.file.size;
    if (total <= capBytes) return;
    const oldest = [...entries.values()].filter((e) => e.file.sha256 !== keep && e.readers === 0).sort((a, b) => a.lastUse - b.lastUse);
    for (const e of oldest) {
      if (total <= capBytes) break;
      // Re-checked here, not only in the filter: a stream may have opened it during an earlier await.
      if (e.readers > 0 || entries.get(e.file.sha256) !== e) continue;
      total -= e.file.size;
      await drop(e.file.sha256);
    }
  }

  async function readSlice(e: Entry, start: number, endExclusive: number): Promise<Buffer> {
    const handle = await fsp.open(bin(e.file.sha256), 'r');
    try {
      const out = Buffer.alloc(endExclusive - start);
      let read = 0;
      while (read < out.length) {
        const { bytesRead } = await handle.read(out, read, out.length - read, start + read);
        if (bytesRead === 0) throw new Error('cache file shrank');
        read += bytesRead;
      }
      return out;
    } finally {
      await handle.close();
    }
  }

  return {
    async stream(file, start, end, fetchRange) {
      const e = await open(file);
      if (start < 0 || end < start || end >= file.size) throw new Error('bad range');
      const first = Math.floor(start / chunkSize);
      const last = Math.floor(end / chunkSize);
      e.readers++;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        e.readers--;
      };
      try {
        await ensureChunk(e, first, fetchRange);
        await evict(file.sha256);
      } catch (err) {
        release();
        throw err;
      }
      let index = first;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            await ensureChunk(e, index, fetchRange);
            const from = Math.max(start, index * chunkSize);
            const to = Math.min(end + 1, (index + 1) * chunkSize);
            controller.enqueue(await readSlice(e, from, to));
            if (index++ === last) {
              // Hashing up to 200 MB must not hold the last bytes of a video; the reader count keeps the file
              // from eviction until the hash is done, and a mismatch drops it for the next request.
              controller.close();
              void verifyIfComplete(e)
                .catch(() => undefined)
                .finally(release);
            }
          } catch (err) {
            release();
            controller.error(err);
          }
        },
        cancel() {
          release();
        },
      });
    },

    async withFile(file, fetchRange, use) {
      const e = await open(file);
      e.readers++;
      try {
        for (let i = 0; i < e.count; i++) await ensureChunk(e, i, fetchRange);
        await verifyIfComplete(e);
        return await use(bin(file.sha256));
      } finally {
        e.readers--;
        await evict(file.sha256).catch(() => undefined);
      }
    },

    dispose() {
      disposed = true;
    },
  };
}

/** Only ever a `.../media` folder: this is a recursive delete, so it refuses anything else outright. */
export async function removeMediaCache(dir: string): Promise<void> {
  if (path.basename(dir) !== 'media') throw new Error('not a media cache folder');
  await fsp.rm(dir, { recursive: true, force: true });
}
