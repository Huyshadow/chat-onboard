import type http from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { COMPLETE_TIMEOUT_MS, MEDIA_TIMEOUT_MS, type MediaErrorKind } from '@chat/adapters/media/media-api';
import { inlineMime, MAX_UPLOAD_BYTES } from '@shared/media';
import type { AuthBridge, BridgeReply, BridgeRequest } from './auth-bridge';
import { compressorFor } from './compress';

export interface MediaBridge {
  /** `target` is the page's URL and `cookies` what the server already parsed from it; the reply is written to `res`. */
  handle(req: http.IncomingMessage, res: http.ServerResponse, target: URL, cookies: BridgeRequest): Promise<void>;
  /**
   * GET /api/difference?pts= and /api/history?conv_id=&before= (v1/1 catch-up, spec §8.3): the same public core base and
   * the same cookie-to-Bearer identity as media. The answer passes through as it is, a 429 with its Retry-After.
   */
  handleSync(req: http.IncomingMessage, res: http.ServerResponse, target: URL, cookies: BridgeRequest): Promise<void>;
}

/** The difference client caps a page at 4 MiB; the bridge passes up to that much on. */
const MAX_SYNC_REPLY = 4 * 1024 * 1024;
/** Ids and pts of at most 15 digits: all below Number.MAX_SAFE_INTEGER, so Number() never rounds one. */
const DIGITS = /^\d{1,15}$/;
const SAFE_CURSOR = /^\d{1,16}$/;
/** A react key as the server makes them (builtins' names, custom `c<hex>`); the list is comma-separated, ≤ 500 of them. */
const REACT_KEY = /^[A-Za-z0-9_-]{1,64}$/;
const REACT_KEYS = /^[A-Za-z0-9_-]{1,64}(,[A-Za-z0-9_-]{1,64}){0,499}$/;
/** What the difference client reads from a status; anything else the core says is "unavailable" (503). */
const SYNC_STATUS = new Set([400, 401, 403, 404]);

/** The chunk size ceiling the media client accepts from the service (`chunk_size`); no chunk the page sends is bigger. */
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_START_BYTES = 16 * 1024;
/** The service's JSON answers: a 422/403 body, a catalogue page, and a react log page (500 rows of about 120 bytes is 60 KB). */
const MAX_JSON_REPLY = 1024 * 1024;
const SHA256 = /^[0-9a-f]{64}$/i;
const RANGE = /^bytes=(\d+-\d*|-\d+)$/;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ROUTE = new RegExp(`^/api/media(?:/(?<id>${UUID})(?:/(?:(?<action>status|complete)|chunks/(?<n>\\d{1,6})))?)?$`, 'i');

/** The statuses the media client maps to a kind of its own; anything else the service says is "unavailable" (503). */
const KIND: Record<number, MediaErrorKind> = { 400: 'bad_request', 404: 'not_found', 409: 'conflict', 413: 'too_large', 416: 'range', 422: 'rejected' };

const Start = z.object({ size: z.number().int().positive(), sha256: z.string(), mime: z.string(), name: z.string(), purpose: z.literal('react').optional() });
/** v1/5: a custom react file (proto.MaxReactBytes). */
const MAX_REACT_UPLOAD_BYTES = 10 * 1024 * 1024;

interface Identity {
  /** What the upstream call carries: the session's user and device, and its access token. */
  headers: Record<string, string>;
  cookies: string[];
}

/** A Retry-After worth passing on: delay-seconds, or an HTTP date (RFC 9110); anything else (or a header too long) is dropped. */
function retryAfterOf(value: string | null): string | null {
  const v = value?.trim() ?? '';
  if (/^\d{1,9}$/.test(v)) return v;
  return v.length > 0 && v.length <= 64 && /^[A-Za-z0-9 ,:-]+$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null;
}

const fail = (status: number, error: MediaErrorKind | 'session_ended', cookies: string[] = []): BridgeReply => ({ status, body: { error }, cookies });
const unavailable = (cookies: string[] = []) => fail(503, 'unavailable', cookies);

function send(res: http.ServerResponse, reply: BridgeReply) {
  if (res.destroyed) return;
  if (reply.cookies.length > 0) res.setHeader('Set-Cookie', reply.cookies);
  res.writeHead(reply.status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(reply.body));
}

/** The 413 goes out at once; what the page is still sending is read and dropped by Node, within the server's request timeout. */
const tooLarge = (res: http.ServerResponse, cookies: string[]) => send(res, fail(413, 'too_large', cookies));

async function readBody(req: http.IncomingMessage, cap: number): Promise<Buffer | null> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > cap) return null;
    parts.push(chunk as Buffer);
  }
  return Buffer.concat(parts);
}

async function readCapped(res: Response, cap: number): Promise<string | null> {
  const bytes = new Uint8Array(await res.arrayBuffer());
  return bytes.length > cap ? null : new TextDecoder().decode(bytes);
}

/**
 * The browser's way to the media service (browser attachments spec, "Browser server"). The page and its Worker can
 * talk only to their own origin, so uploads and downloads come here: the refresh cookie names the session, and the
 * call goes to a fixed upstream path as that session's user and device. Nothing in the request chooses a path, an
 * identity or a header beyond the three named below.
 */
export function createMediaBridge(deps: { bridge: Pick<AuthBridge, 'session' | 'token'>; base: string | null; fetch?: typeof fetch }): MediaBridge {
  const doFetch = deps.fetch ?? fetch;

  /**
   * Who the cookie belongs to. The media service reads `X-Chat-User`/`X-Chat-Device` when it runs open and verifies the
   * Bearer token when it holds `CHAT_AUTH_SECRET`; both ride along so one bridge works against either.
   */
  async function identify(cookies: BridgeRequest): Promise<Identity | BridgeReply> {
    const who = await deps.bridge.session(cookies);
    if (who.status !== 200) return unavailable();
    const { user, device } = who.body as { user: { id: string } | null; device?: string };
    if (user === null) return fail(401, 'session_ended', who.cookies);
    const issued = await deps.bridge.token(cookies);
    const set = [...new Set([...who.cookies, ...issued.cookies])];
    if (issued.status === 401) return fail(401, 'session_ended', set);
    const accessToken = (issued.body as { accessToken?: unknown } | null)?.accessToken;
    if (issued.status !== 200 || typeof accessToken !== 'string' || typeof device !== 'string') return unavailable(set);
    return { headers: { 'X-Chat-User': user.id, 'X-Chat-Device': device, Authorization: `Bearer ${accessToken}` }, cookies: set };
  }

  /** One upstream call. Resolves null when it cannot be made; `ms` bounds the wait for the answer, not a body still streaming. */
  async function call(res: http.ServerResponse, path: string, init: RequestInit, ms: number): Promise<Response | null> {
    const abort = new AbortController();
    const timer = setTimeout(() => { abort.abort(); }, ms);
    res.once('close', () => { if (!res.writableFinished) abort.abort(); });
    try {
      // redirect: 'error' — a 3xx would carry the identity headers to wherever it pointed.
      return await doFetch(`${deps.base}${path}`, { ...init, signal: abort.signal, redirect: 'error' });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The service's JSON answer, passed on as it is; an error status becomes the kind the media client maps it to. */
  async function relay(res: http.ServerResponse, up: Response | null, cookies: string[]) {
    if (up === null) return send(res, unavailable(cookies));
    if (!up.ok) {
      await up.body?.cancel();
      // The core's brake (a react part download, spec diagram 3): a 429 or 503 with a Retry-After keeps both, so the page's
      // download queue waits as long as the core asked. Without a readable Retry-After it is the plain 503 below.
      const after = (up.status === 429 || up.status === 503) ? retryAfterOf(up.headers.get('Retry-After')) : null;
      if (after !== null) {
        if (res.destroyed) return;
        if (cookies.length > 0) res.setHeader('Set-Cookie', cookies);
        res.writeHead(up.status, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': after });
        res.end(JSON.stringify({ error: 'unavailable' }));
        return;
      }
      return send(res, KIND[up.status] ? fail(up.status, KIND[up.status]!, cookies) : unavailable(cookies));
    }
    if (up.status === 204) {
      await up.body?.cancel();
      if (!res.destroyed) { if (cookies.length > 0) res.setHeader('Set-Cookie', cookies); res.writeHead(204).end(); }
      return;
    }
    const text = await readCapped(up, MAX_JSON_REPLY).catch(() => null);
    if (text === null) return send(res, unavailable(cookies));
    if (cookies.length > 0) res.setHeader('Set-Cookie', cookies);
    res.writeHead(up.status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(text);
  }

  /**
   * v1/5: POST /reacts/custom and DELETE /reacts/{key}, with the session's identity. A 422 is an answer (rejected, with
   * its reason), so its body passes on like a 200's.
   */
  async function reactWrite(req: http.IncomingMessage, res: http.ServerResponse, path: string, method: 'POST' | 'DELETE', cookies: BridgeRequest, limit = MAX_START_BYTES) {
    if (deps.base === null) return send(res, unavailable());
    const who = await identify(cookies);
    if ('status' in who) return send(res, who);
    let body: string | undefined;
    if (method === 'POST') {
      const raw = await readBody(req, limit);
      if (raw === null) return tooLarge(res, who.cookies);
      body = raw.toString('utf8');
    }
    const up = await call(res, path, { method, headers: { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...who.headers }, ...(body !== undefined && { body }) }, MEDIA_TIMEOUT_MS);
    if (up === null) return send(res, unavailable(who.cookies));
    if (up.status === 422 || up.status === 403) {
      const text = await readCapped(up, MAX_JSON_REPLY).catch(() => null);
      if (who.cookies.length > 0) res.setHeader('Set-Cookie', who.cookies);
      res.writeHead(up.status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(text ?? '{}');
      return;
    }
    if (up.status === 401) {
      await up.body?.cancel();
      return send(res, fail(401, 'session_ended', who.cookies));
    }
    return relay(res, up, who.cookies);
  }

  async function putChunk(req: http.IncomingMessage, res: http.ServerResponse, path: string, who: Identity) {
    const sha = req.headers['x-chunk-sha256'];
    if (typeof sha !== 'string' || !SHA256.test(sha)) return send(res, fail(400, 'bad_request', who.cookies));
    if (Number(req.headers['content-length'] ?? 0) > MAX_CHUNK_BYTES) return tooLarge(res, who.cookies);
    let total = 0;
    let over = false;
    // Not `for await (… of req)`: leaving that early destroys the request, and its socket with it, before the 413 is read.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        req.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_CHUNK_BYTES) {
            over = true;
            req.removeAllListeners('data'); // the rest is read and dropped
            controller.error(new Error('chunk too large'));
          } else {
            controller.enqueue(chunk);
            if (controller.desiredSize !== null && controller.desiredSize <= 0) req.pause();
          }
        });
        req.on('end', () => { if (!over) controller.close(); });
        req.on('error', (err) => { controller.error(err); });
      },
      pull() { req.resume(); },
    });
    const up = await call(res, path, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Sha256': sha, ...who.headers },
      body,
      duplex: 'half',
    } as RequestInit, MEDIA_TIMEOUT_MS);
    if (over) return tooLarge(res, who.cookies);
    await relay(res, up, who.cookies);
  }

  async function getFile(req: http.IncomingMessage, res: http.ServerResponse, path: string, download: boolean, who: Identity) {
    const range = req.headers.range;
    const up = await call(res, path, { method: 'GET', headers: { ...(typeof range === 'string' && RANGE.test(range) ? { Range: range } : {}), ...who.headers } }, MEDIA_TIMEOUT_MS);
    if (up === null || (up.status !== 200 && up.status !== 206)) return relay(res, up, who.cookies);
    // The type comes from our own table, never from the service's string: a stored SVG or HTML file is a download.
    const inline = inlineMime(up.headers.get('content-type') ?? '');
    const headers: Record<string, string> = { 'Content-Type': inline ?? 'application/octet-stream', 'Accept-Ranges': 'bytes', Vary: 'Accept-Encoding' };
    if (inline === null || download) headers['Content-Disposition'] = 'attachment';
    // Judged on the service's own type: a react part's JSON is served as octet-stream above, but still compresses.
    const compress = up.body === null ? null : compressorFor(req, up.status, up.headers.get('content-type'), up.headers.get('content-encoding'));
    if (compress) headers['Content-Encoding'] = compress.encoding;
    for (const name of compress ? [] : ['Content-Length', 'Content-Range']) {
      const value = up.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    if (who.cookies.length > 0) res.setHeader('Set-Cookie', who.cookies);
    res.writeHead(up.status, headers);
    if (up.body === null) { res.end(); return; }
    // A download the page walks away from, or a service that dies halfway, ends the response; it never leaves one hanging.
    const body = Readable.fromWeb(up.body as Parameters<typeof Readable.fromWeb>[0]);
    await (compress ? pipeline(body, compress.stream, res) : pipeline(body, res)).catch(() => { res.destroy(); });
  }

  return {
    async handle(req, res, target, cookies) {
      const groups = ROUTE.exec(target.pathname)?.groups;
      if (!groups) return send(res, fail(404, 'not_found'));
      const { id, action, n } = groups;
      const method = !id ? 'POST' : n !== undefined ? 'PUT' : action === 'complete' ? 'POST' : 'GET';
      if (req.method !== method) return send(res, fail(405, 'bad_request'));
      if (deps.base === null) return send(res, unavailable());
      const who = await identify(cookies);
      if ('status' in who) return send(res, who);

      if (!id) {
        const raw = await readBody(req, MAX_START_BYTES);
        if (raw === null) return tooLarge(res, who.cookies);
        let meta: z.ZodSafeParseResult<z.infer<typeof Start>>;
        try { meta = Start.safeParse(JSON.parse(raw.toString('utf8'))); } catch { return send(res, fail(400, 'bad_request', who.cookies)); }
        if (!meta.success) return send(res, fail(400, 'bad_request', who.cookies));
        if (meta.data.size > MAX_UPLOAD_BYTES || (meta.data.purpose === 'react' && meta.data.size > MAX_REACT_UPLOAD_BYTES)) return send(res, fail(413, 'too_large', who.cookies));
        return relay(res, await call(res, '/media', { method: 'POST', headers: { 'Content-Type': 'application/json', ...who.headers }, body: JSON.stringify(meta.data) }, MEDIA_TIMEOUT_MS), who.cookies);
      }
      if (n !== undefined) return putChunk(req, res, `/media/${id}/chunks/${Number(n)}`, who);
      if (action === 'status') return relay(res, await call(res, `/media/${id}/status`, { method: 'GET', headers: who.headers }, MEDIA_TIMEOUT_MS), who.cookies);
      if (action === 'complete') return relay(res, await call(res, `/media/${id}/complete`, { method: 'POST', headers: who.headers }, COMPLETE_TIMEOUT_MS), who.cookies);
      return getFile(req, res, `/media/${id}`, target.searchParams.get('download') === '1', who);
    },

    async handleSync(req, res, target, cookies) {
      const route = target.pathname;
      let path: string | null = null;
      if (route === '/api/difference') {
        const pts = target.searchParams.get('pts') ?? '';
        if (DIGITS.test(pts)) path = `/difference?pts=${Number(pts)}`;
      } else if (route === '/api/reacts') {
        // v1/5 catalogue (spec §6.5): since_rev and the stored other-owner keys pass on, checked.
        const since = target.searchParams.get('since_rev') ?? '0';
        const keys = target.searchParams.get('keys');
        // The core's catalogue rev is 16 digits (a safe integer), like the react log cursor.
        if (SAFE_CURSOR.test(since) && Number.isSafeInteger(Number(since)) && (keys === null || REACT_KEYS.test(keys))) {
          path = `/reacts?since_rev=${Number(since)}${keys === null ? '' : `&keys=${keys}`}`;
        }
      } else if (route === '/api/reacts/custom' && req.method === 'POST') {
        return reactWrite(req, res, '/reacts/custom', 'POST', cookies);
      } else if (route === '/api/reacts/log') {
        // v11: the receiver's, the sender's (for its own taps) and the scheduled sync's pull of a chat's react log; the core checks every limit.
        const conv = target.searchParams.get('conv') ?? '';
        const since = target.searchParams.get('since') ?? '';
        const limit = target.searchParams.get('limit');
        if (DIGITS.test(conv) && SAFE_CURSOR.test(since) && Number.isSafeInteger(Number(since)) && (limit === null || DIGITS.test(limit))) {
          path = `/reacts/log?conv=${Number(conv)}&since=${Number(since)}${limit === null ? '' : `&limit=${Number(limit)}`}`;
        }
      } else if (route.startsWith('/api/reacts/')) {
        const key = route.slice('/api/reacts/'.length);
        if (req.method === 'DELETE') return REACT_KEY.test(key) ? reactWrite(req, res, `/reacts/${key}`, 'DELETE', cookies) : send(res, fail(400, 'bad_request'));
        if (REACT_KEY.test(key)) path = `/reacts/${key}`;
      } else if (route === '/api/history') {
        const conv = target.searchParams.get('conv_id') ?? '';
        const before = target.searchParams.get('before');
        if (DIGITS.test(conv) && (before === null || DIGITS.test(before))) path = `/history?conv_id=${Number(conv)}${before === null ? '' : `&before=${Number(before)}`}`;
      } else {
        return send(res, fail(404, 'not_found'));
      }
      if (req.method !== 'GET') return send(res, fail(405, 'bad_request'));
      if (path === null) return send(res, fail(400, 'bad_request'));
      if (deps.base === null) return send(res, unavailable());
      const who = await identify(cookies);
      if ('status' in who) return send(res, who);
      const cont = req.headers['x-difference-continue'];
      const up = await call(res, path, { method: 'GET', headers: { ...(cont === '1' ? { 'X-Difference-Continue': '1' } : {}), ...who.headers } }, MEDIA_TIMEOUT_MS);
      if (up === null) return send(res, unavailable(who.cookies));
      if (up.status === 429) {
        await up.body?.cancel();
        if (who.cookies.length > 0) res.setHeader('Set-Cookie', who.cookies);
        res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': up.headers.get('Retry-After') ?? '1' });
        res.end(JSON.stringify({ error: 'rate_limited' }));
        return;
      }
      if (!up.ok) {
        await up.body?.cancel();
        if (up.status === 401) return send(res, fail(401, 'session_ended', who.cookies));
        return send(res, SYNC_STATUS.has(up.status) ? fail(up.status, KIND[up.status] ?? 'bad_request', who.cookies) : unavailable(who.cookies));
      }
      const text = await readCapped(up, MAX_SYNC_REPLY).catch(() => null);
      if (text === null) return send(res, unavailable(who.cookies));
      if (who.cookies.length > 0) res.setHeader('Set-Cookie', who.cookies);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(text);
    },
  };
}
