import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer, request } from 'node:http';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseServerList } from '../../../scripts/web/relay';
import { startWebServer } from '../../../scripts/web/server';
import { AuthError, type AuthClient, type TokenSet } from '../../../src/chat/adapters/auth/auth-client';
import { DEFAULT_REACTION_CONFIG } from '../../../src/shared/reaction-config';

const tokens = (n: number): TokenSet => ({ accessToken: `access-${n}`, accessExpiresIn: 900, refreshToken: `refresh-${n}`, sessionExpiresIn: 604_800, user: { id: 'alice', displayName: 'Alice' } });
let rotations = 0;
const fakeAuth: AuthClient = {
  async login(req) { if (req.password !== 'pw') throw new AuthError('invalid_credentials'); return tokens(++rotations); },
  async refresh() { return tokens(++rotations); },
  async logout() { return undefined; },
};

/** The account service's directory, as the bridge sees it: every call is recorded, then answered by path. */
const directoryCalls: Array<{ url: string; method: string; authorization: string | null }> = [];
const directoryFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  directoryCalls.push({ url: String(input), method: init?.method ?? 'GET', authorization: new Headers(init?.headers).get('authorization') });
  if (url.pathname === '/presence') return Response.json({ online: ['bob'] });
  if (url.pathname === '/users/search') return Response.json({ users: [{ id: 'bob', display_name: 'Bob' }], total: 1 });
  if (init?.method === 'POST') return Response.json({ conv_id: 7, kind: 'direct', created: true });
  return Response.json({ conversations: [{ conv_id: 7, kind: 'direct', title: null, peer: 'bob', member_count: 2 }] });
}) as typeof fetch;

describe('loopback web server', () => {
  let root: string;
  let server: Awaited<ReturnType<typeof startWebServer>>;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'df-web-'));
    await mkdir(path.join(root, 'assets'));
    await writeFile(path.join(root, 'index.html'), '<h1>DeskFlow web</h1>');
    await writeFile(path.join(root, 'assets', 'app.js'), 'export {};');
    server = await startWebServer({ port: 0, assetsDir: root, chatServers: parseServerList('localhost:7001,localhost:7002'), authUrl: 'http://127.0.0.1:1', createAuth: () => fakeAuth, directoryFetch });
    directoryCalls.length = 0;
  });
  afterEach(async () => { await server?.close(); await rm(root, { recursive: true, force: true }); });

  it('serves only contained build assets with restrictive headers', async () => {
    const res = await fetch(server.url);
    expect(await res.text()).toContain('DeskFlow web');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect((await fetch(`${server.url}/assets/app.js`)).headers.get('content-type')).toContain('javascript');
    expect((await fetch(`${server.url}/package.json`)).status).toBe(404);
    expect((await fetch(`${server.url}/%2e%2e%2fpackage.json`)).status).toBe(404);
    await symlink(path.join(root, '..'), path.join(root, 'assets', 'outside'));
    expect((await fetch(`${server.url}/assets/outside`)).status).toBe(404);
  });

  it('lets the reaction animation worker compile its bundled wasm, and serves it as application/wasm', async () => {
    await writeFile(path.join(root, 'assets', 'dotlottie-player-abc.wasm'), new Uint8Array([0, 97, 115, 109]));
    const csp = (await fetch(server.url)).headers.get('content-security-policy') ?? '';
    expect(csp.split('; ').find((d) => d.startsWith('script-src '))).toBe("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).toContain("worker-src 'self'");
    expect(csp).not.toContain("'unsafe-eval'");
    // blob: is for the custom react stills the Worker kept (drawn from their bytes, so each is fetched once); only images may load from it.
    expect(csp.split('; ').filter((d) => d.includes('blob:'))).toEqual(["img-src 'self' blob:"]);
    expect((await fetch(`${server.url}/assets/dotlottie-player-abc.wasm`)).headers.get('content-type')).toBe('application/wasm');
  });

  it('opens connect-src to the observe collector only when the harness names it', async () => {
    const csp = (await fetch(server.url)).headers.get('content-security-policy') ?? '';
    expect(csp).toContain(`connect-src 'self' ws://${new URL(server.url).host};`);
    const observed = await startWebServer({ port: 0, assetsDir: root, chatServers: parseServerList('localhost:7001'), authUrl: 'http://127.0.0.1:1', createAuth: () => fakeAuth, observeOrigin: 'http://127.0.0.1:7090' });
    try {
      const withObserve = (await fetch(observed.url)).headers.get('content-security-policy') ?? '';
      expect(withObserve).toContain(`connect-src 'self' ws://${new URL(observed.url).host} http://127.0.0.1:7090;`);
    } finally {
      await observed.close();
    }
  });

  it('exposes only the configured chat servers, in order, and the default reaction config', async () => {
    expect(await (await fetch(`${server.url}/api/config`)).json()).toEqual({ chatServers: ['127.0.0.1:7001', '127.0.0.1:7002'], reaction: DEFAULT_REACTION_CONFIG });
  });

  it('hands the page the reaction config it was started with', async () => {
    const reaction = { ...DEFAULT_REACTION_CONFIG, renderer: 'lottie-svg', workers: 4, maxWorkers: 4, interactStop: true } as const;
    const other = await startWebServer({ port: 0, assetsDir: root, chatServers: parseServerList('localhost:7001'), authUrl: 'http://127.0.0.1:1', createAuth: () => fakeAuth, reaction });
    try {
      expect(((await (await fetch(`${other.url}/api/config`)).json()) as { reaction: unknown }).reaction).toEqual(reaction);
    } finally {
      await other.close();
    }
  });

  describe('account calls', () => {
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${server.url}/api/auth/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: server.url, ...headers }, body: JSON.stringify(body) });
    const cookieHeader = (res: Response) => res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

    it('login sets HttpOnly cookies, then token and session work from them', async () => {
      const login = await post('login', { login: 'alice', password: 'pw' });
      expect(login.status).toBe(200);
      expect(await login.json()).toEqual({ user: { id: 'alice', displayName: 'Alice' } });
      expect(login.headers.getSetCookie().every((c) => c.includes('HttpOnly') && c.includes('SameSite=Strict') && c.includes('Path=/api'))).toBe(true);
      const cookie = cookieHeader(login);
      const token = await post('token', {}, { cookie });
      expect(await token.json()).toMatchObject({ accessToken: expect.stringMatching(/^access-/) });
      const session = await fetch(`${server.url}/api/auth/session`, { headers: { cookie } });
      expect(await session.json()).toEqual({ user: { id: 'alice', displayName: 'Alice' }, device: expect.stringMatching(/^web-/) });
    });

    it('a wrong password is a 401 with the copy and no cookie', async () => {
      const res = await post('login', { login: 'alice', password: 'no' });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: 'invalid_credentials', message: 'Invalid account name or password' });
      expect(res.headers.getSetCookie()).toEqual([]);
    });

    it('logout clears the cookie', async () => {
      const cookie = cookieHeader(await post('login', { login: 'alice', password: 'pw' }));
      const out = await post('logout', {}, { cookie });
      expect(await out.json()).toEqual({ notice: null });
      expect(out.headers.getSetCookie().join()).toContain('deskflow_rt=; ');
    });

    it('refuses a POST from another origin, a non-JSON body, and a body naming a server', async () => {
      expect((await post('login', { login: 'alice', password: 'pw' }, { origin: 'http://evil.test' })).status).toBe(403);
      expect((await post('login', { login: 'alice', password: 'pw' }, { 'content-type': 'text/plain' })).status).toBe(415);
      expect((await post('login', { login: 'alice', password: 'pw', server: 'localhost:7001' })).status).toBe(400);
    });

    it('serves nothing for GET on the POST routes or unknown names', async () => {
      expect((await fetch(`${server.url}/api/auth/login`)).status).toBe(405);
      expect((await fetch(`${server.url}/api/auth/other`)).status).toBe(404);
    });
  });

  describe('directory calls', () => {
    const base = () => `${server.url}/api/directory`;
    const signIn = async () => {
      const login = await fetch(`${server.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: server.url }, body: JSON.stringify({ login: 'alice', password: 'pw' }) });
      return login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    };
    const create = (headers: Record<string, string>) =>
      fetch(`${base()}/conversations`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ kind: 'direct', members: ['bob'] }) });

    it('GET users reaches the account service with the session\'s access token', async () => {
      const cookie = await signIn();
      const res = await fetch(`${base()}/users?q=${encodeURIComponent('bo&b')}&limit=50`, { headers: { cookie } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ users: [{ id: 'bob', displayName: 'Bob' }], total: 1 });
      expect(directoryCalls).toHaveLength(1);
      expect(directoryCalls[0]!.authorization).toMatch(/^Bearer access-\d+$/);
      expect(new URL(directoryCalls[0]!.url).searchParams.get('q')).toBe('bo&b');
      expect(new URL(directoryCalls[0]!.url).searchParams.get('limit')).toBe('5');
    });

    it('GET conversations lists, and POST conversations creates, from the same origin', async () => {
      const cookie = await signIn();
      const list = await fetch(`${base()}/conversations`, { headers: { cookie } });
      expect(await list.json()).toEqual({ conversations: [{ convId: 7, kind: 'direct', title: null, peer: 'bob', memberCount: 2, members: [] }] });
      const made = await create({ cookie, origin: server.url });
      expect(made.status).toBe(200);
      expect(await made.json()).toEqual({ convId: 7, kind: 'direct', title: null, created: true });
      expect(directoryCalls.map((c) => c.method)).toEqual(['GET', 'POST']);
    });

    it('GET presence reaches the account service with the session\'s access token', async () => {
      const cookie = await signIn();
      const res = await fetch(`${base()}/presence?users=bob,cy`, { headers: { cookie } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ online: ['bob'] });
      expect(directoryCalls).toHaveLength(1);
      expect(new URL(directoryCalls[0]!.url).pathname).toBe('/presence');
      expect(new URL(directoryCalls[0]!.url).searchParams.get('users')).toBe('bob,cy');
      expect(directoryCalls[0]!.authorization).toMatch(/^Bearer access-\d+$/);
    });

    it('presence is GET only and needs a session', async () => {
      const cookie = await signIn();
      expect((await fetch(`${base()}/presence?users=bob`, { method: 'POST', headers: { cookie, origin: server.url } })).status).toBe(405);
      const res = await fetch(`${base()}/presence?users=bob`);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'session_ended' });
    });

    it('refuses a POST without a same-origin Origin before calling the account service', async () => {
      const cookie = await signIn();
      expect((await create({ cookie })).status).toBe(403);
      expect((await create({ cookie, origin: 'http://evil.test' })).status).toBe(403);
      expect(directoryCalls).toHaveLength(0);
    });

    it('answers 405 for a wrong method, 404 for any other name, 415 for a non-JSON POST', async () => {
      const cookie = await signIn();
      expect((await fetch(`${base()}/users`, { method: 'POST', headers: { cookie, origin: server.url } })).status).toBe(405);
      expect((await fetch(`${base()}/conversations`, { method: 'DELETE', headers: { cookie, origin: server.url } })).status).toBe(405);
      expect((await fetch(`${base()}/anything-else`, { headers: { cookie } })).status).toBe(404);
      expect((await fetch(`${base()}/users/extra`, { headers: { cookie } })).status).toBe(404);
      expect((await create({ cookie, origin: server.url, 'content-type': 'text/plain' })).status).toBe(415);
      expect(directoryCalls).toHaveLength(0);
    });

    it('answers 401 session_ended when there is no session cookie', async () => {
      const res = await fetch(`${base()}/conversations`);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'session_ended' });
      expect(directoryCalls).toHaveLength(0);
    });

    it('carries the no-store and CSP headers like every other response', async () => {
      const res = await fetch(`${base()}/conversations`, { headers: { cookie: await signIn() } });
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('content-security-policy')).toContain("connect-src 'self'");
      expect(res.headers.get('content-type')).toContain('application/json');
    });
  });

  it('retired the HTTP chat API: /api/chat is not served', async () => {
    expect((await fetch(`${server.url}/api/chat`)).status).toBe(404);
    expect((await fetch(server.url, { method: 'POST' })).status).toBe(405);
  });

  it('passes only POST /svc/observe/events to the collector, and only when observing is on', async () => {
    const seen: Array<{ method?: string; url?: string; body: string }> = [];
    const collector = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => { seen.push({ method: req.method, url: req.url, body }); res.writeHead(204).end(); });
    });
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(collector.address() as { port: number }).port}`;
    const observed = await startWebServer({ port: 0, assetsDir: root, chatServers: parseServerList('localhost:7001'), authUrl: 'http://127.0.0.1:1', createAuth: () => fakeAuth, svc: { auth: base, core: base, observe: base } });
    try {
      expect((await fetch(`${observed.url}/svc/observe/events`, { method: 'POST', body: '{"event":"react.tap"}\n' })).status).toBe(204);
      expect((await fetch(`${observed.url}/svc/observe/stream`)).status).toBe(404);
      expect((await fetch(`${observed.url}/svc/observe/`)).status).toBe(404);
      expect((await fetch(`${observed.url}/svc/observe/okr/state`, { method: 'POST' })).status).toBe(405);
      expect((await fetch(`${server.url}/svc/observe/events`, { method: 'POST', body: '{}' })).status).toBe(405);
      expect(seen).toEqual([{ method: 'POST', url: '/events', body: '{"event":"react.tap"}\n' }]);
    } finally {
      await observed.close();
      await new Promise<void>((resolve) => collector.close(() => resolve()));
    }
  });

  it('passes /svc/auth and /svc/core through to the services with the Bearer token, and no cookie either way', async () => {
    const seen: Array<{ method?: string; url?: string; auth?: string; cookie?: string; body: string }> = [];
    const upstream = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, cookie: req.headers.cookie, body });
        res.writeHead(201, { 'content-type': 'application/json', 'set-cookie': 'x=1' }).end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const proxied = await startWebServer({ port: 0, assetsDir: root, chatServers: parseServerList('localhost:7001'), authUrl: 'http://127.0.0.1:1', createAuth: () => fakeAuth, svc: { auth: base, core: `${base}/core` } });
    try {
      const login = await fetch(`${proxied.url}/svc/auth/auth/login?x=1`, { method: 'POST', headers: { authorization: 'Bearer t1', cookie: 'df_refresh=secret' }, body: '{"login":"a"}' });
      expect(login.status).toBe(201);
      expect(login.headers.get('set-cookie')).toBeNull();
      expect(await login.json()).toEqual({ ok: true });
      expect((await fetch(`${proxied.url}/svc/core/media/abc`, { headers: { authorization: 'Bearer t2' } })).status).toBe(201);
      expect(seen).toEqual([
        { method: 'POST', url: '/auth/login?x=1', auth: 'Bearer t1', cookie: undefined, body: '{"login":"a"}' },
        { method: 'GET', url: '/core/media/abc', auth: 'Bearer t2', cookie: undefined, body: '' },
      ]);
      expect((await fetch(`${server.url}/svc/auth/auth/login`)).status).toBe(404);
    } finally {
      await proxied.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('rejects cross-site and rebound Host requests', async () => {
    const rebound = await new Promise<number>((resolve, reject) => {
      const req = request(server.url, { headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject);
      req.end();
    });
    expect(rebound).toBe(403);
    expect((await fetch(server.url, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
  });

  it('opens the page from a link on another site, but nothing else cross-site', async () => {
    // fetch() forces its own Sec-Fetch-Mode, so send raw requests.
    const send = (headers: Record<string, string>, path = '/', method = 'GET') => new Promise<number>((resolve, reject) => {
      const req = request(`${server.url}${path}`, { method, headers }, (res) => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject);
      req.end();
    });
    const link = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
    expect(await send(link)).toBe(200);
    expect(await send(link, '/index.html')).toBe(200);
    expect(await send(link, '/api/config')).toBe(403);
    expect(await send(link, '/theme-init.js')).toBe(403);
    expect(await send(link, '/', 'POST')).toBe(403);
    expect(await send({ ...link, 'Sec-Fetch-Dest': 'iframe' })).toBe(403);
  });

  it('serves the tunnel origin from DESKFLOW_PUBLIC_URL beside the loopback one, with wss in connect-src', async () => {
    const tunneled = await startWebServer({ port: 0, assetsDir: root, chatServers: parseServerList('localhost:7001'), authUrl: 'http://127.0.0.1:1', createAuth: () => fakeAuth, publicUrl: 'https://chat.example.com' });
    const send = (headers: Record<string, string>, method = 'GET', path = '/') => new Promise<{ status: number; csp: string }>((resolve, reject) => {
      const req = request(`${tunneled.url}${path}`, { method, headers }, (res) => { res.resume(); resolve({ status: res.statusCode!, csp: String(res.headers['content-security-policy'] ?? '') }); });
      req.on('error', reject);
      req.end(method === 'POST' ? JSON.stringify({ login: 'alice', password: 'pw' }) : undefined);
    });
    try {
      const page = await send({ Host: 'chat.example.com' });
      expect(page.status).toBe(200);
      expect(page.csp).toContain("connect-src 'self' wss://chat.example.com;");
      const json = { Host: 'chat.example.com', 'Content-Type': 'application/json' };
      expect((await send({ ...json, Origin: 'https://chat.example.com' }, 'POST', '/api/auth/login')).status).toBe(200);
      expect((await send({ ...json, Origin: tunneled.url }, 'POST', '/api/auth/login')).status).toBe(403);
      // A new direct chat from the tunnel page: past the origin check (no session here, so not 200), and still refused from another origin.
      expect((await send({ ...json, Origin: 'https://chat.example.com' }, 'POST', '/api/directory/conversations')).status).not.toBe(403);
      expect((await send({ ...json, Origin: tunneled.url }, 'POST', '/api/directory/conversations')).status).toBe(403);
      expect((await send({ Host: 'evil.example' })).status).toBe(403);
      expect((await fetch(tunneled.url)).status).toBe(200);
    } finally {
      await tunneled.close();
    }
  });

  describe('asset delivery', () => {
    // node:http, not fetch: fetch decompresses on its own, so the bytes on the wire are only visible here.
    const raw = (pathname: string, encoding?: string) => new Promise<{ headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
      const u = new URL(pathname, server.url);
      const req = request({ host: u.hostname, port: u.port, path: u.pathname, headers: encoding ? { 'Accept-Encoding': encoding } : {} }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
    const clip = JSON.stringify({ v: '5.7', layers: Array.from({ length: 200 }, (_, i) => ({ ind: i, nm: `layer ${i}`, ks: { o: { a: 0, k: 100 } } })) });

    beforeEach(async () => {
      await writeFile(path.join(root, 'assets', 'hover-AbC123xY.json'), clip);
      await writeFile(path.join(root, 'assets', 'idle-Zz9_8yX7.webp'), new Uint8Array(64).fill(7));
    });

    it('hashed build files are cached for a year; the page and the API are never cached', async () => {
      expect((await raw('/assets/hover-AbC123xY.json')).headers['cache-control']).toBe('public, max-age=31536000, immutable');
      expect((await raw('/')).headers['cache-control']).toBe('no-store');
      expect((await raw('/api/config')).headers['cache-control']).toBe('no-store');
    });

    it('sends brotli when the browser takes it, gzip when it takes only gzip, and the raw file otherwise', async () => {
      const br = await raw('/assets/hover-AbC123xY.json', 'gzip, deflate, br');
      expect(br.headers['content-encoding']).toBe('br');
      expect(br.headers.vary).toBe('Accept-Encoding');
      expect(brotliDecompressSync(br.body).toString()).toBe(clip);
      expect(br.body.length).toBeLessThan(clip.length / 5);
      const gz = await raw('/assets/hover-AbC123xY.json', 'gzip');
      expect(gz.headers['content-encoding']).toBe('gzip');
      expect(gunzipSync(gz.body).toString()).toBe(clip);
      const plain = await raw('/assets/hover-AbC123xY.json');
      expect(plain.headers['content-encoding']).toBeUndefined();
      expect(plain.body.toString()).toBe(clip);
      expect(plain.headers['content-type']).toBe('application/json; charset=utf-8');
    });

    it('leaves already-compressed images as they are', async () => {
      const webp = await raw('/assets/idle-Zz9_8yX7.webp', 'br');
      expect(webp.headers['content-encoding']).toBeUndefined();
      expect(webp.headers['content-type']).toBe('image/webp');
      expect(webp.body.length).toBe(64);
    });
  });
});

