import { backoffDelay } from '@chat/application/engine/backoff';
import { missingChunks, planChunks, type ChunkRange } from './chunks';
import { MediaError } from './media-api';

export interface MediaApi {
  /** Same sha256 as an earlier upload → the same mediaId (content addressing: a re-upload is free). */
  /** `purpose: 'react'` (v1/5) makes the service cap the size at 10 MB before any byte is sent. */
  start(meta: { size: number; sha256: string; mime: string; name: string; purpose?: 'react' }): Promise<{ mediaId: string; chunkSize: number }>;
  status(mediaId: string): Promise<{ stored: string }>;
  /** Idempotent per index: sending chunk 3 twice stores it once. */
  putChunk(mediaId: string, index: number, bytes: Uint8Array, sha256: string): Promise<void>;
  complete(mediaId: string): Promise<{ mediaId: string }>;
}

export interface UploadOptions {
  file: { size: number; sha256: string; mime: string; name: string; purpose?: 'react' };
  api: MediaApi;
  read(range: ChunkRange): Promise<{ bytes: Uint8Array; sha256: string }>;
  onProgress?(done: number, total: number): void;
  concurrency?: number;
  maxAttempts?: number;
  /** status → send the missing chunks → complete, repeated when complete says chunks are missing or bad. */
  maxRounds?: number;
  delay?(ms: number): Promise<void>;
  signal?: AbortSignal;
}

/**
 * Resumable chunked upload: ask what the server already has, send only the rest with a small window
 * in flight (backpressure: 3 × 512 KiB, not 200 MB of buffers), retry a failed chunk alone with
 * backoff, and finish only when every chunk is stored. A permanent answer (400, 404, 413) is not retried.
 * Interrupting it at any point loses nothing: the next call resumes from the server's bitmap.
 */
export async function uploadFile(opts: UploadOptions): Promise<{ mediaId: string }> {
  const concurrency = opts.concurrency ?? 3;
  const maxAttempts = opts.maxAttempts ?? 5;
  const delay =
    opts.delay ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        // Resolving early is enough: the next attempt checks the signal before it reads.
        const done = () => {
          clearTimeout(timer);
          opts.signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        opts.signal?.addEventListener('abort', done, { once: true });
      }));
  const throwIfAborted = () => {
    if (opts.signal?.aborted) throw new Error('upload aborted');
  };

  throwIfAborted();
  const maxRounds = opts.maxRounds ?? 3;
  const { mediaId, chunkSize } = await opts.api.start(opts.file);
  const plan = planChunks(opts.file.size, chunkSize);

  for (let round = 0; ; round++) {
    const { stored } = await opts.api.status(mediaId);
    const queue = missingChunks(stored, plan.length);
    let done = plan.length - queue.length;
    opts.onProgress?.(done, plan.length);
    // The first failure stops every worker from taking another chunk, and is reported only once the ones
    // already in flight have settled: nothing keeps uploading after the caller was told it failed.
    let failure: { err: unknown } | null = null;

    async function worker() {
      for (let index = queue.shift(); index !== undefined && !failure; index = queue.shift()) {
        for (let attempt = 0; ; attempt++) {
          try {
            throwIfAborted();
            const { bytes, sha256 } = await opts.read(plan[index]!);
            await opts.api.putChunk(mediaId, index, bytes, sha256);
            break;
          } catch (err) {
            if (failure) return;
            if (opts.signal?.aborted || attempt + 1 >= maxAttempts || (err instanceof MediaError && !err.retryable)) {
              failure = { err };
              return;
            }
            await delay(backoffDelay(attempt));
            if (failure) return;
          }
        }
        opts.onProgress?.(++done, plan.length);
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
    if (failure) throw (failure as { err: unknown }).err;
    throwIfAborted();
    try {
      return await opts.api.complete(mediaId);
    } catch (err) {
      // 409: a chunk the bitmap claimed was lost (its bit is cleared now). 422: the whole file failed its
      // hash and the server forgot every chunk. Either way the next status says what to send again.
      const again = err instanceof MediaError && (err.kind === 'conflict' || err.kind === 'rejected');
      if (!again || round + 1 >= maxRounds) throw err;
    }
  }
}
