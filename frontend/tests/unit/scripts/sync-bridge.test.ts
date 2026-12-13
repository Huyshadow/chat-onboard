import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseServerList } from '../../../scripts/web/relay';
import { startWebServer } from '../../../scripts/web/server';
import type { AuthClient, TokenSet } from '../../../src/chat/adapters/auth/auth-client';

// The browser Worker's getDifference/history (v1/1): the page origin's /api/difference and /api/history, on the same
// cookie-to-Bearer path as /api/media.
const tokens = (n: number): TokenSet => ({ accessToken: `access-${n}`, accessExpiresIn: 900, refreshToken: `refresh-${n}`, sessionExpiresIn: 604_800, user: { id: 'alice', displayName: 'Alice' } });
let rotations = 0;
const fakeAuth: AuthClient = {
  async login() { return tokens(++rotations); },
  async refresh() { return tokens(++rotations); },
  async logout() { return undefined; },
};

describe('browser sync bridge', () => {
  let root: string;
  let upstream: Server;
  const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
  let web: Awaited<ReturnType<typeof startWebServer>>;

  beforeEach(async () => {
    seen.length = 0;
    root = await mkdtemp(path.join(os.tmpdir(), 'df-sync-'));
    await writeFile(path.join(root, 'index.html'), '<h1>DeskFlow web</h1>');
    upstream = createServer((req, res) => {
      seen.push({ url: req.url ?? '', headers: req.headers });
      if (req.url === '/difference?pts=429') {
        res.writeHead(429, { 'Retry-After': '7' }).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ updates: [], pts: 5, more: false }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const mediaUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    web = await startWebServer({ port: 0, assetsDir: root, chatServers: parseServerList('localhost:7001'), authUrl: 'http://127.0.0.1:1', createAuth: () => fakeAuth, mediaUrl });
  });
  afterEach(async () => {
    await web.close();
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    await rm(root, { recursive: true, force: true });
  });

  const signIn = async (): Promise<string> => {
    const res = await fetch(`${web.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: web.url }, body: JSON.stringify({ login: 'alice', password: 'pw' }) });
    return res.headers.getSetCookie().map((c) => c.split(';')[0]!).join('; ');
  };

  it('calls the core as the cookie\'s session, with its Bearer token, and passes the page through', async () => {
    const cookie = await signIn();
    const res = await fetch(`${web.url}/api/difference?pts=5`, { headers: { cookie, 'x-chat-user': 'mallory', 'x-difference-continue': '1' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ updates: [], pts: 5, more: false });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('/difference?pts=5');
    expect(seen[0]!.headers['x-chat-user']).toBe('alice');
    expect(seen[0]!.headers.authorization).toMatch(/^Bearer access-\d+$/);
    expect(seen[0]!.headers['x-difference-continue']).toBe('1');
  });

  it('passes a 429 on with its Retry-After', async () => {
    const cookie = await signIn();
    const res = await fetch(`${web.url}/api/difference?pts=429`, { headers: { cookie } });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('7');
  });

  it('builds the history path itself and refuses anything but digits', async () => {
    const cookie = await signIn();
    expect((await fetch(`${web.url}/api/history?conv_id=3&before=9`, { headers: { cookie } })).status).toBe(200);
    expect(seen.at(-1)!.url).toBe('/history?conv_id=3&before=9');
    expect((await fetch(`${web.url}/api/difference?pts=1%26x=2`, { headers: { cookie } })).status).toBe(400);
    expect((await fetch(`${web.url}/api/history?conv_id=../media`, { headers: { cookie } })).status).toBe(400);
    expect(seen).toHaveLength(1);
  });

  it('relays the react log (GET /api/reacts/log) with the session\'s identity, builds the path itself, and refuses anything but digits', async () => {
    const cookie = await signIn();
    expect((await fetch(`${web.url}/api/reacts/log?conv=3&since=120&limit=500`, { headers: { cookie } })).status).toBe(200);
    expect(seen.at(-1)!.url).toBe('/reacts/log?conv=3&since=120&limit=500');
    expect(seen.at(-1)!.headers['x-chat-user']).toBe('alice');
    expect((await fetch(`${web.url}/api/reacts/log?conv=3&since=0`, { headers: { cookie } })).status).toBe(200);
    expect(seen.at(-1)!.url).toBe('/reacts/log?conv=3&since=0');
    const before = seen.length;
    expect((await fetch(`${web.url}/api/reacts/log?conv=3&since=1%26x=2`, { headers: { cookie } })).status).toBe(400);
    expect((await fetch(`${web.url}/api/reacts/log?conv=../media&since=0`, { headers: { cookie } })).status).toBe(400);
    expect((await fetch(`${web.url}/api/reacts/log?since=0`, { headers: { cookie } })).status).toBe(400);
    expect(seen).toHaveLength(before);
    // The old pull is gone: POST /api/reacts/pull is refused and never reaches the core.
    expect((await fetch(`${web.url}/api/reacts/pull`, { method: 'POST', headers: { cookie, origin: web.url }, body: '{}' })).status).toBe(405);
    expect(seen).toHaveLength(before);
  });

  it('forwards a safe 16-digit catalogue since_rev (the core\'s rev is 16 digits) and rejects out-of-range or non-digit ones', async () => {
    const cookie = await signIn();
    const rev = '1796958671940915';
    expect((await fetch(`${web.url}/api/reacts?since_rev=${rev}`, { headers: { cookie } })).status).toBe(200);
    expect(seen.at(-1)!.url).toBe(`/reacts?since_rev=${rev}`);
    expect((await fetch(`${web.url}/api/reacts?since_rev=${rev}&keys=fire,c0ffee`, { headers: { cookie } })).status).toBe(200);
    expect(seen.at(-1)!.url).toBe(`/reacts?since_rev=${rev}&keys=fire,c0ffee`);
    const before = seen.length;
    expect((await fetch(`${web.url}/api/reacts?since_rev=9007199254740992`, { headers: { cookie } })).status).toBe(400);
    expect((await fetch(`${web.url}/api/reacts?since_rev=12x`, { headers: { cookie } })).status).toBe(400);
    expect(seen).toHaveLength(before);
  });

  it('forwards safe 16-digit react log cursors and rejects out-of-range or non-digit cursors', async () => {
    const cookie = await signIn();
    const maxSafe = '9007199254740991';
    expect((await fetch(`${web.url}/api/reacts/log?conv=3&since=${maxSafe}`, { headers: { cookie } })).status).toBe(200);
    expect(seen.at(-1)!.url).toBe(`/reacts/log?conv=3&since=${maxSafe}`);
    const before = seen.length;
    expect((await fetch(`${web.url}/api/reacts/log?conv=3&since=9007199254740992`, { headers: { cookie } })).status).toBe(400);
    expect((await fetch(`${web.url}/api/reacts/log?conv=3&since=12x`, { headers: { cookie } })).status).toBe(400);
    expect(seen).toHaveLength(before);
  });

  it('takes ids of at most 15 digits, so Number() never rounds them on the way up', async () => {
    const cookie = await signIn();
    expect((await fetch(`${web.url}/api/difference?pts=999999999999999`, { headers: { cookie } })).status).toBe(200);
    expect(seen.at(-1)!.url).toBe('/difference?pts=999999999999999');
    // 16 digits: above Number.MAX_SAFE_INTEGER (9007199254740991) they would be rounded.
    expect((await fetch(`${web.url}/api/difference?pts=9999999999999999`, { headers: { cookie } })).status).toBe(400);
    expect((await fetch(`${web.url}/api/history?conv_id=9999999999999999`, { headers: { cookie } })).status).toBe(400);
    expect((await fetch(`${web.url}/api/history?conv_id=3&before=9999999999999999`, { headers: { cookie } })).status).toBe(400);
    expect(seen).toHaveLength(1);
  });

  it('answers 401 session_ended without a session', async () => {
    const res = await fetch(`${web.url}/api/difference?pts=0`);
    expect(res.status).toBe(401);
    expect(seen).toEqual([]);
  });
});
