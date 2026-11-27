import { z } from 'zod';
import type { MediaApi } from './uploader';

export const MEDIA_TIMEOUT_MS = 10_000;
// complete assembles, hashes and fsyncs up to 200 MiB on the server before it answers.
export const COMPLETE_TIMEOUT_MS = 120_000;
const MAX_JSON_BYTES = 4_096;

export type MediaErrorKind = 'bad_request' | 'not_found' | 'conflict' | 'too_large' | 'rejected' | 'range' | 'unavailable' | 'session_ended';

/** retryable: the same request may simply be sent again (ZL-M3 answers 503 "retry"; a timeout or a dropped socket). */
export class MediaError extends Error {
  constructor(
    readonly kind: MediaErrorKind,
    readonly status: number | null,
  ) {
    super(`media ${kind}${status === null ? '' : ` (${status})`}`);
    this.name = 'MediaError';
  }

  get retryable(): boolean {
    return this.kind === 'unavailable' || this.kind === 'rejected';
  }
}

// 404 for "not yours" and "no such id" alike (ZL-M3 decision 6): we cannot tell which, so neither do we.
const KIND_BY_STATUS: Record<number, MediaErrorKind> = { 400: 'bad_request', 401: 'session_ended', 404: 'not_found', 409: 'conflict', 413: 'too_large', 416: 'range', 422: 'rejected' };

const MediaId = z.uuid();
const Created = z.object({ media_id: MediaId, chunk_size: z.number().int().min(1).max(16 * 1024 * 1024) });
// 200 MiB / 512 KiB = 400 chunks = 50 bytes of bitmap; 1 KiB of base64 is generous for any chunk size we accept.
const Status = z.object({ stored: z.string().max(1_024), size: z.number().int().positive(), complete: z.boolean() });
const Completed = z.object({ media_id: MediaId });

export interface MediaClientOptions {
  base: string;
  user: string;
  device: string;
  /** The device's access token, asked for before every request: a media service holding CHAT_AUTH_SECRET trusts only this. */
  token?: () => Promise<string>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  completeTimeoutMs?: number;
  signal?: AbortSignal;
}

/** The browser reaches the media routes through the page's own origin, which authenticates by cookie: no identity headers. */
export interface BrowserMediaClientOptions {
  base: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  completeTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface MediaClient extends MediaApi {
  /** Bytes [start, end) of a finished file, checked against the Content-Range the server answers with. */
  getRange(mediaId: string, start: number, end: number): Promise<Uint8Array>;
}

/**
 * The headers a device's direct HTTP call carries: its identity, and its access token as a Bearer when it has one.
 * A token that cannot be had rejects with `ended()`. Shared with the getDifference client (difference-api.ts).
 */
export function deviceIdentity(
  opts: { user: string; device: string; token?: () => Promise<string> },
  ended: () => Error = () => new MediaError('session_ended', null),
): () => Promise<Record<string, string>> {
  const identity = { 'X-Chat-User': opts.user, 'X-Chat-Device': opts.device };
  const token = opts.token;
  if (!token) return async () => identity;
  return async () => {
    let bearer: string;
    try {
      bearer = await token();
    } catch {
      throw ended();
    }
    return { ...identity, Authorization: `Bearer ${bearer}` };
  };
}

export function createMediaClient(opts: MediaClientOptions): MediaClient {
  return buildClient(opts, deviceIdentity(opts));
}

export function createBrowserMediaClient(opts: BrowserMediaClientOptions): MediaApi {
  return buildClient(opts, async () => ({}));
}

function buildClient(opts: BrowserMediaClientOptions, identity: () => Promise<Record<string, string>>): MediaClient {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? MEDIA_TIMEOUT_MS;

  async function request(path: string, init: RequestInit & { headers?: Record<string, string> }, ms = timeoutMs): Promise<Response> {
    const headers = { ...init.headers, ...await identity() };
    const timeout = AbortSignal.timeout(ms);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    let res: Response;
    try {
      // redirect: 'error' — a 3xx would carry the identity headers to wherever it pointed.
      res = await doFetch(`${opts.base}${path}`, { ...init, headers, signal, redirect: 'error' });
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      throw new MediaError('unavailable', null);
    }
    if (res.ok) return res;
    await res.body?.cancel();
    throw new MediaError(KIND_BY_STATUS[res.status] ?? 'unavailable', res.status);
  }

  async function json<T>(res: Response, schema: z.ZodType<T>): Promise<T> {
    const bytes = await readCapped(res, MAX_JSON_BYTES);
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new MediaError('unavailable', res.status);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new MediaError('unavailable', res.status);
    return parsed.data;
  }

  const idPath = (mediaId: string) => {
    if (!MediaId.safeParse(mediaId).success) throw new MediaError('bad_request', null);
    return `/media/${mediaId}`;
  };

  return {
    async start(meta) {
      const res = await request('/media', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ size: meta.size, sha256: meta.sha256, mime: meta.mime, name: meta.name, ...(meta.purpose && { purpose: meta.purpose }) }),
      });
      const created = await json(res, Created);
      return { mediaId: created.media_id, chunkSize: created.chunk_size };
    },

    async status(mediaId) {
      const res = await request(`${idPath(mediaId)}/status`, { method: 'GET' });
      const { stored } = await json(res, Status);
      return { stored };
    },

    async putChunk(mediaId, index, bytes, sha256) {
      const res = await request(`${idPath(mediaId)}/chunks/${index}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Sha256': sha256 },
        // A copy that owns its memory: a view may sit in a shared pool slab, which BodyInit does not accept.
        body: new Uint8Array(bytes),
      });
      await res.body?.cancel();
    },

    async complete(mediaId) {
      const res = await request(`${idPath(mediaId)}/complete`, { method: 'POST' }, opts.completeTimeoutMs ?? COMPLETE_TIMEOUT_MS);
      const done = await json(res, Completed);
      if (done.media_id !== mediaId) throw new MediaError('unavailable', res.status);
      return { mediaId: done.media_id };
    },

    async getRange(mediaId, start, end) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) throw new MediaError('range', null);
      const res = await request(idPath(mediaId), { method: 'GET', headers: { Range: `bytes=${start}-${end - 1}` } });
      // A 200 would be the whole file: never what we asked for, and possibly 200 MiB.
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range') ?? '');
      if (res.status !== 206 || !range || Number(range[1]) !== start || Number(range[2]) !== end - 1) {
        await res.body?.cancel();
        throw new MediaError('unavailable', res.status);
      }
      const bytes = await readCapped(res, end - start);
      if (bytes.length !== end - start) throw new MediaError('unavailable', res.status);
      return bytes;
    },
  };
}

/** Reads at most `cap` bytes; a body that runs past it is refused rather than buffered. */
export async function readCapped(res: Response, cap: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel();
        throw new MediaError('unavailable', res.status);
      }
      parts.push(value);
    }
  } catch (err) {
    if (err instanceof MediaError) throw err;
    throw new MediaError('unavailable', res.status);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}
