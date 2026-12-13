import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import { encodeBitmap, planChunks } from '../../src/chat/adapters/media/chunks';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const headerRecord = (headers: Headers) => {
  const values: Record<string, string> = {};
  headers.forEach((value, key) => { values[key] = value; });
  return values;
};

export interface Upload {
  owner: string;
  size: number;
  sha256: string;
  mime: string;
  name: string;
  chunks: Map<number, Buffer>;
  data: Buffer | null;
}

/** The parts of ZL-M3's media service the client depends on, with switches for the failures it can produce. */
export function fakeZlM3(CHUNK = 512 * 1024) {
  const uploads = new Map<string, Upload>();
  const shared = new Set<string>();
  const seen: { method: string; url: string; headers: http.IncomingHttpHeaders }[] = [];
  /** Every chunk PUT the service accepted, in order, so a spec can tell a resumed upload from a restarted one. */
  const stored: { mediaId: string; index: number }[] = [];
  const faults = {
    loseChunkAtComplete: null as number | null,
    corruptAtComplete: false,
    status: new Map<string, number>(),
    hang: false,
    redirect: false,
    hugeJson: false,
    ignoreRange: false,
    /** Sent as Retry-After on a forced status (the core's brake: 429 / 503). */
    retryAfter: null as string | null,
    /** Holds each chunk PUT (served over HTTP only) until the promise settles, so a spec can act mid-upload. A PUT whose caller left meanwhile is dropped unstored. */
    beforeChunk: null as ((index: number) => Promise<void>) | null,
  };
  const send = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), {
    status, headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
  });
  const handle = (req: { method: string; url: string; headers: http.IncomingHttpHeaders }, body: Buffer): Response | undefined => {
    seen.push({ method: req.method!, url: req.url!, headers: req.headers });
    if (faults.hang) return;
    if (faults.redirect) return new Response(null, { status: 302, headers: { Location: '/elsewhere' } });
    const forced = faults.status.get(`${req.method} ${req.url!.replace(/[0-9a-f-]{36}/, ':id')}`);
    if (forced) {
      if (faults.retryAfter === null) return send(forced, { code: 'x' });
      return new Response(JSON.stringify({ code: 'x' }), { status: forced, headers: { 'Content-Type': 'application/json', 'Retry-After': faults.retryAfter } });
    }
    const user = req.headers['x-chat-user'];
    if (!user || !req.headers['x-chat-device']) return send(400, { code: 'bad_request' });

    const m = /^\/media(?:\/([^/]+)(?:\/(status|complete|chunks\/(\d+)))?)?$/.exec(req.url!);
    if (!m) return send(404);
    const [, id, action, n] = m;
    if (!id && req.method === 'POST') {
      const meta = JSON.parse(body.toString()) as { size: number; sha256: string; mime: string; name: string };
      if (meta.size > 200 * 1024 * 1024) return send(413, { code: 'bad_request' });
      if (faults.hugeJson) return send(200, { media_id: randomUUID(), chunk_size: CHUNK, pad: 'x'.repeat(10_000) });
      const existing = [...uploads].find(([, u]) => u.owner === user && u.sha256 === meta.sha256);
      const mediaId = existing?.[0] ?? randomUUID();
      if (!existing) uploads.set(mediaId, { owner: String(user), size: meta.size, sha256: meta.sha256, mime: meta.mime, name: meta.name, chunks: new Map(), data: null });
      return send(200, { media_id: mediaId, chunk_size: CHUNK });
    }
    const u = id ? uploads.get(id) : undefined;
    // ZL-M3 also lets a member of a conversation the file was shared in GET it; `shared` stands in for that.
    const readable = u && (u.owner === user || (req.method === 'GET' && !action && shared.has(id!)));
    if (!u || !readable) return send(404, { code: 'forbidden' });
    const count = planChunks(u.size, CHUNK).length;
    if (action === 'status') return send(200, { stored: encodeBitmap(new Set(u.chunks.keys()), count), size: u.size, complete: !!u.data });
    if (n !== undefined && req.method === 'PUT') {
      const index = Number(n);
      if (sha(body) !== req.headers['x-chunk-sha256']) return send(422, { code: 'bad_request' });
      u.chunks.set(index, body);
      stored.push({ mediaId: id!, index });
      return send(204);
    }
    if (action === 'complete') {
      if (faults.loseChunkAtComplete !== null) {
        u.chunks.delete(faults.loseChunkAtComplete);
        faults.loseChunkAtComplete = null;
      }
      if (u.chunks.size < count) return send(409, { code: 'bad_request' });
      if (faults.corruptAtComplete) {
        faults.corruptAtComplete = false;
        u.chunks.clear();
        return send(422, { code: 'bad_request' });
      }
      u.data = Buffer.concat([...u.chunks].sort((a, b) => a[0] - b[0]).map(([, c]) => c));
      return send(200, { media_id: id });
    }
    if (!action && req.method === 'GET') {
      if (!u.data) return send(409);
      const r = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range));
      // The real service answers with the stored mime and ranges through http.ServeContent.
      if (!r || faults.ignoreRange) return new Response(new Uint8Array(u.data), { headers: { 'Content-Type': u.mime } });
      const [start, end] = [Number(r[1]), Math.min(Number(r[2]), u.data.length - 1)];
      if (start >= u.data.length) return send(416);
      return new Response(new Uint8Array(u.data.subarray(start, end + 1)), {
        status: 206, headers: { 'Content-Type': u.mime, 'Content-Range': `bytes ${start}-${end}/${u.data.length}` },
      });
    }
    return send(404);
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const signal = init?.signal ?? request.signal;
    signal.throwIfAborted();
    const response = handle({ method: request.method, url: new URL(request.url).pathname, headers: headerRecord(request.headers) }, Buffer.from(await request.arrayBuffer()));
    if (!response) return new Promise<Response>((_resolve, reject) => {
      const aborted = () => reject(signal.reason);
      signal.addEventListener('abort', aborted, { once: true });
      if (signal.aborted) aborted();
    });
    if (response.status >= 300 && response.status < 400 && request.redirect === 'error') throw new TypeError('redirect refused');
    return response;
  };
  // eslint-disable-next-line @typescript-eslint/no-misused-promises -- node:http ignores the handler's return value
  const server = http.createServer(async (req, res) => {
    const parts: Buffer[] = [];
    try {
      for await (const p of req) parts.push(p as Buffer);
    } catch {
      return; // the caller gave up mid-body
    }
    const chunk = req.method === 'PUT' ? /\/chunks\/(\d+)$/.exec(req.url!) : null;
    if (chunk && faults.beforeChunk) {
      await faults.beforeChunk(Number(chunk[1]));
      if (res.destroyed || req.socket.destroyed) return;
    }
    const response = handle({ method: req.method!, url: req.url!, headers: req.headers }, Buffer.concat(parts));
    if (!response) return;
    res.writeHead(response.status, headerRecord(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  /** What the server's own record says, for a fake CS that fills attachments the way ZL-M3 does. */
  const record = (mediaId: string) => {
    const u = uploads.get(mediaId);
    return u?.data ? { size: u.size, sha256: u.sha256, mime: u.mime, name: u.name } : null;
  };
  return { server, fetch, uploads, seen, stored, faults, record, shared };
}

