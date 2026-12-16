import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMediaBridge } from '../../../scripts/web/media-bridge';
import { parseServerList } from '../../../scripts/web/relay';
import { startWebServer } from '../../../scripts/web/server';
import { AuthError, type AuthClient, type TokenSet } from '../../../src/chat/adapters/auth/auth-client';
import { MAX_UPLOAD_BYTES } from '../../../src/shared/media';
import { fakeZlM3 } from '../../helpers/fake-zl-m3';

const tokens = (n: number): TokenSet => ({ accessToken: `access-${n}`, accessExpiresIn: 900, refreshToken: `refresh-${n}`, sessionExpiresIn: 604_800, user: { id: 'alice', displayName: 'Alice' } });
let rotations = 0;
const fakeAuth: AuthClient = {
  async login(req) { if (req.password !== 'pw') throw new AuthError('invalid_credentials'); return tokens(++rotations); },
  async refresh() { return tokens(++rotations); },
  async logout() { return undefined; },
};

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const ID = '0b0f2f6e-6a0e-4a3e-9d52-1a2b3c4d5e6f';

describe('browser media bridge', () => {
  let root: string;
  let upstream: ReturnType<typeof fakeZlM3>;
  let upstreamUrl: string;
  const servers: Array<Awaited<ReturnType<typeof startWebServer>>> = [];
  let web: Awaited<ReturnType<typeof startWebServer>>;

  const startWeb = async (mediaUrl: string | undefined) => {
    const started = await startWebServer({ port: 0, assetsDir: root, chatServers: parseServerList('localhost:7001'), authUrl: 'http://127.0.0.1:1', createAuth: () => fakeAuth, mediaUrl });
    servers.push(started);
    return started;
  };
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'df-media-'));
    await writeFile(path.join(root, 'index.html'), '<h1>DeskFlow web</h1>');
    upstream = fakeZlM3();
    await new Promise<void>((resolve) => upstream.server.listen(0, '127.0.0.1', resolve));
    upstreamUrl = `http://127.0.0.1:${(upstream.server.address() as AddressInfo).port}`;
    web = await startWeb(upstreamUrl);
  });
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.close()));
    upstream.server.closeAllConnections();
    await new Promise((resolve) => upstream.server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });

  const signIn = async (): Promise<{ cookie: string; device: string }> => {
    const res = await fetch(`${web.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: web.url }, body: JSON.stringify({ login: 'alice', password: 'pw' }) });
    const jar = res.headers.getSetCookie().map((c) => c.split(';')[0]!);
    return { cookie: jar.join('; '), device: jar.find((c) => c.startsWith('deskflow_device='))!.slice('deskflow_device='.length) };
  };
  const call = (cookie: string | null, method: string, route: string, init: { body?: string | Uint8Array; headers?: Record<string, string> } = {}) =>
    fetch(`${web.url}/api/media${route}`, { method, body: init.body, headers: { ...(method === 'GET' ? {} : { origin: web.url }), ...(cookie ? { cookie } : {}), ...init.headers } });
  /** Uploads `bytes` as one chunk and completes it, the way the page's coordinator would. */
  const upload = async (cookie: string, bytes: Buffer, mime: string): Promise<string> => {
    const started = await call(cookie, 'POST', '', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ size: bytes.length, sha256: sha(bytes), mime, name: 'f' }) });
    const { media_id: id } = await started.json() as { media_id: string };
    expect((await call(cookie, 'PUT', `/${id}/chunks/0`, { headers: { 'x-chunk-sha256': sha(bytes) }, body: new Uint8Array(bytes) })).status).toBe(204);
    expect((await call(cookie, 'POST', `/${id}/complete`)).status).toBe(200);
    return id;
  };

  it("forwards the session's user and device, never the request's", async () => {
    const { cookie, device } = await signIn();
    const res = await call(cookie, 'POST', '', {
      headers: { 'content-type': 'application/json', 'x-chat-user': 'mallory', 'x-chat-device': 'web-mallory' },
      body: JSON.stringify({ size: 3, sha256: sha(Buffer.from('abc')), mime: 'image/png', name: 'a.png' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ media_id: expect.any(String), chunk_size: expect.any(Number) });
    expect(upstream.seen).toHaveLength(1);
    expect(upstream.seen[0]!.url).toBe('/media');
    expect(upstream.seen[0]!.headers['x-chat-user']).toBe('alice');
    expect(upstream.seen[0]!.headers['x-chat-device']).toBe(device);
  });

  it("forwards the session's access token as Bearer", async () => {
    const { cookie } = await signIn();
    const issued = await (await fetch(`${web.url}/api/auth/token`, { method: 'POST', headers: { cookie, origin: web.url } })).json() as { accessToken: string };
    await call(cookie, 'POST', '', {
      headers: { 'content-type': 'application/json', authorization: 'Bearer evil' },
      body: JSON.stringify({ size: 3, sha256: sha(Buffer.from('abc')), mime: 'image/png', name: 'a.png' }),
    });
    expect(upstream.seen[0]!.headers.authorization).toBe(`Bearer ${issued.accessToken}`);
  });

  it('no cookie → 401 session_ended', async () => {
    for (const [method, route] of [['POST', ''], ['GET', `/${ID}/status`], ['GET', `/${ID}`]] as const) {
      const res = await call(null, method, route, { headers: { 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'session_ended' });
    }
    expect(upstream.seen).toHaveLength(0);
  });

  it('a write from another origin is refused', async () => {
    const { cookie } = await signIn();
    const res = await call(cookie, 'POST', '', { headers: { origin: 'http://evil', 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(403);
    expect(upstream.seen).toHaveLength(0);
  });

  it('an oversize start is refused here', async () => {
    const { cookie } = await signIn();
    const res = await call(cookie, 'POST', '', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ size: MAX_UPLOAD_BYTES + 1, sha256: sha(Buffer.from('x')), mime: 'image/png', name: 'big.png' }) });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'too_large' });
    expect(upstream.seen).toHaveLength(0);
  });

  it('a chunk body over 16 MiB is refused', async () => {
    const { cookie } = await signIn();
    const res = await call(cookie, 'PUT', `/${ID}/chunks/0`, { headers: { 'x-chunk-sha256': sha(Buffer.alloc(1)) }, body: new Uint8Array(16 * 1024 * 1024 + 1) });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'too_large' });
    expect(upstream.seen).toHaveLength(0);
  });

  it('a chunk streamed without a length is cut off past 16 MiB', async () => {
    const { cookie } = await signIn();
    const status = await new Promise<number>((resolve) => {
      const req = request(`${web.url}/api/media/${ID}/chunks/0`, { method: 'PUT', headers: { cookie, origin: web.url, 'x-chunk-sha256': sha(Buffer.alloc(1)), 'transfer-encoding': 'chunked' } }, (res) => { res.resume(); resolve(res.statusCode!); });
      // The server drops the connection once it has answered, so the rest of the upload may hit a closed socket.
      req.on('error', () => undefined);
      const piece = Buffer.alloc(1024 * 1024);
      let sent = 0;
      const pump = () => {
        while (sent < 20) {
          sent++;
          if (!req.write(piece)) { req.once('drain', pump); return; }
        }
        req.end();
      };
      pump();
    });
    expect(status).toBe(413);
    expect(upstream.seen.filter((r) => r.method === 'PUT')).toHaveLength(0);
  });

  it('Range is forwarded and 206 comes back', async () => {
    const { cookie } = await signIn();
    const id = await upload(cookie, Buffer.from('0123456789'), 'image/png');
    const res = await call(cookie, 'GET', `/${id}`, { headers: { range: 'bytes=2-5' } });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(await res.text()).toBe('2345');
    expect(upstream.seen.at(-1)!.headers.range).toBe('bytes=2-5');
  });

  it('a JSON or SVG body (a react part) is compressed when the client takes it; an image or a range is not', async () => {
    const { cookie } = await signIn();
    const lottie = JSON.stringify({ v: '5.7.0', layers: Array.from({ length: 200 }, (_, i) => ({ ind: i, ty: 4, ks: {} })) });
    const json = await upload(cookie, Buffer.from(lottie), 'application/json');
    const br = await call(cookie, 'GET', `/${json}`, { headers: { 'accept-encoding': 'br' } });
    expect(br.headers.get('content-encoding')).toBe('br');
    expect(br.headers.get('content-length')).toBeNull();
    expect(await br.text()).toBe(lottie);
    const gzip = await call(cookie, 'GET', `/${await upload(cookie, Buffer.from('<svg/>'), 'image/svg+xml')}`, { headers: { 'accept-encoding': 'gzip' } });
    expect(gzip.headers.get('content-encoding')).toBe('gzip');
    expect(await gzip.text()).toBe('<svg/>');
    const png = await call(cookie, 'GET', `/${await upload(cookie, Buffer.from('0123456789'), 'image/png')}`, { headers: { 'accept-encoding': 'br' } });
    expect(png.headers.get('content-encoding')).toBeNull();
    expect(await png.text()).toBe('0123456789');
    const range = await call(cookie, 'GET', `/${json}`, { headers: { 'accept-encoding': 'br', range: 'bytes=0-3' } });
    expect(range.status).toBe(206);
    expect(range.headers.get('content-encoding')).toBeNull();
    expect(await range.text()).toBe(lottie.slice(0, 4));
  });

  it('svg is never served inline', async () => {
    const { cookie } = await signIn();
    const id = await upload(cookie, Buffer.from('<svg/>'), 'image/svg+xml');
    const res = await call(cookie, 'GET', `/${id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toBe('attachment');
    expect(await res.text()).toBe('<svg/>');
  });

  it('?download=1 sets attachment on an inline type', async () => {
    const { cookie } = await signIn();
    const id = await upload(cookie, Buffer.from('png!'), 'image/png');
    const inline = await call(cookie, 'GET', `/${id}`);
    expect(inline.headers.get('content-disposition')).toBeNull();
    await inline.arrayBuffer();
    const download = await call(cookie, 'GET', `/${id}?download=1`);
    expect(download.headers.get('content-type')).toBe('image/png');
    expect(download.headers.get('content-disposition')).toBe('attachment');
    await download.arrayBuffer();
  });

  it('upstream errors keep the status and a kind the media client understands', async () => {
    const { cookie } = await signIn();
    const cases: Array<[number, string, number]> = [[404, 'not_found', 404], [409, 'conflict', 409], [416, 'range', 416], [422, 'rejected', 422], [500, 'unavailable', 503], [401, 'unavailable', 503]];
    for (const [upstreamStatus, error, status] of cases) {
      upstream.faults.status.set('POST /media/:id/complete', upstreamStatus);
      const res = await call(cookie, 'POST', `/${ID}/complete`);
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error });
    }
  });

  it("the core's brake reaches the page: a 429 or 503 keeps its status and its Retry-After (seconds or a date); a bad one is dropped", async () => {
    const { cookie } = await signIn();
    const date = new Date(Date.now() + 45_000).toUTCString();
    const cases: Array<[number, string | null, number, string | null]> = [
      [503, '30', 503, '30'], [429, date, 429, date], [429, '7', 429, '7'],
      [503, 'soon', 503, null], [503, null, 503, null], [429, null, 503, null], [500, '30', 503, null],
    ];
    for (const [upstreamStatus, after, status, sent] of cases) {
      upstream.faults.status.set('GET /media/:id', upstreamStatus);
      upstream.faults.retryAfter = after;
      const res = await call(cookie, 'GET', `/${ID}`);
      expect([upstreamStatus, after, res.status, res.headers.get('Retry-After')]).toEqual([upstreamStatus, after, status, sent]);
      expect(await res.json()).toEqual({ error: 'unavailable' });
    }
    upstream.faults.retryAfter = null;
  });

  it('unknown media paths 404', async () => {
    const { cookie } = await signIn();
    for (const route of ['/x/y/z', '/not-a-uuid', '/not-a-uuid/status', `/${ID}/chunks/abc`, `/${ID}/other`]) {
      expect((await call(cookie, 'GET', route)).status).toBe(404);
    }
    expect((await call(cookie, 'DELETE', `/${ID}`)).status).toBe(405);
    expect(upstream.seen).toHaveLength(0);
  });

  it('upstream redirects are not followed', async () => {
    const { cookie } = await signIn();
    upstream.faults.redirect = true;
    const res = await call(cookie, 'GET', `/${ID}/status`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'unavailable' });
  });

  it('media off: unset or non-loopback DESKFLOW_MEDIA_SERVER answers 503', async () => {
    for (const mediaUrl of [undefined, 'http://media.example.com:18801', 'http://localhost:18801']) {
      web = await startWeb(mediaUrl);
      const { cookie } = await signIn();
      const res = await call(cookie, 'GET', `/${ID}/status`);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'unavailable' });
      expect((await fetch(`${web.url}/api/config`)).status).toBe(200);
    }
    expect(upstream.seen).toHaveLength(0);
  });
});

describe('media bridge identity', () => {
  it("keeps the auth bridge's cookies when the token call fails", async () => {
    const rotated = 'deskflow_rt=refresh-2; Path=/api; HttpOnly';
    const cleared = 'deskflow_rt=; Path=/api; Max-Age=0';
    const media = createMediaBridge({
      base: 'http://127.0.0.1:1',
      bridge: {
        async session() { return { status: 200, body: { user: { id: 'alice' }, device: 'web-1' }, cookies: [rotated] }; },
        async token() { return { status: 403, body: { error: 'device_revoked' }, cookies: [cleared] }; },
      },
      fetch: () => { throw new Error('no upstream call is expected'); },
    });
    const server = createServer((req, res) => { void media.handle(req, res, new URL(req.url!, 'http://web'), { refresh: 'refresh-1', device: 'web-1' }); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/media/${ID}/status`);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'unavailable' });
      expect(res.headers.getSetCookie()).toEqual([rotated, cleared]);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
