import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseServerList } from '../../../scripts/web/relay';
import { startWebServer } from '../../../scripts/web/server';
import { AuthError, type AuthClient, type TokenSet } from '../../../src/chat/adapters/auth/auth-client';

const tokens = (n: number): TokenSet => ({ accessToken: `access-${n}`, accessExpiresIn: 900, refreshToken: `refresh-${n}`, sessionExpiresIn: 604_800, user: { id: 'alice', displayName: 'Alice' } });
let rotations = 0;
const fakeAuth: AuthClient = {
  async login(req) { if (req.password !== 'pw') throw new AuthError('invalid_credentials'); return tokens(++rotations); },
  async refresh() { return tokens(++rotations); },
  async logout() { return undefined; },
};

describe('loopback web server', () => {
  let root: string;
  let server: Awaited<ReturnType<typeof startWebServer>>;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'df-web-'));
    await mkdir(path.join(root, 'assets'));
    await writeFile(path.join(root, 'index.html'), '<h1>DeskFlow web</h1>');
    await writeFile(path.join(root, 'assets', 'app.js'), 'export {};');
    server = await startWebServer({ port: 0, assetsDir: root, chatServers: parseServerList('localhost:7001,localhost:7002'), authUrl: 'http://127.0.0.1:1', createAuth: () => fakeAuth });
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

  it('exposes only the configured chat servers, in order', async () => {
    expect(await (await fetch(`${server.url}/api/config`)).json()).toEqual({ chatServers: ['127.0.0.1:7001', '127.0.0.1:7002'] });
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

  it('retired the HTTP chat API: /api/chat is not served', async () => {
    expect((await fetch(`${server.url}/api/chat`)).status).toBe(404);
    expect((await fetch(server.url, { method: 'POST' })).status).toBe(405);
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
});
