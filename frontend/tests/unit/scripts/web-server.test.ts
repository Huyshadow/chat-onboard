import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startWebServer } from '../../../scripts/web/server';
import { SIGNED_OUT, type WebChatSnapshot } from '../../../src/shared/web-chat';

describe('loopback browser bridge', () => {
  let root: string;
  let server: Awaited<ReturnType<typeof startWebServer>>;
  let now: number;
  let stops: number;
  beforeEach(async () => {
    now = 1000;
    stops = 0;
    root = await mkdtemp(path.join(os.tmpdir(), 'df-web-'));
    await mkdir(path.join(root, 'assets'));
    await writeFile(path.join(root, 'index.html'), '<h1>DeskFlow web</h1>');
    await writeFile(path.join(root, 'assets', 'app.js'), 'export {};');
    server = await startWebServer({ port: 0, assetsDir: root, chatServer: 'localhost:7001', now: () => now,
      createSession: (config) => ({
        snapshot: (): WebChatSnapshot => ({ ...SIGNED_OUT, ...config, state: 'online', conversations: [1] }),
        send: async () => '42', retry: () => true, stop: () => { stops++; },
      }),
    });
  });
  afterEach(async () => { await server?.close(); await rm(root, { recursive: true, force: true }); });

  const configure = { type: 'configure', user: 'alice', server: 'localhost:7001' };
  const post = (body: unknown, cookie?: string, headers: Record<string, string> = {}) => fetch(`${server.url}/api/chat`, {
    method: 'POST', headers: { Origin: server.url, 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }), ...headers }, body: JSON.stringify(body),
  });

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

  it('isolates sessions and preserves a cookie on refresh', async () => {
    expect(await (await fetch(`${server.url}/api/chat`)).json()).toEqual(SIGNED_OUT);
    const alice = await post(configure);
    const cookie = alice.headers.get('set-cookie')!;
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(await (await fetch(`${server.url}/api/chat`, { headers: { Cookie: cookie } })).json()).toMatchObject({ user: 'alice', state: 'online' });
    expect(await (await fetch(`${server.url}/api/chat`)).json()).toEqual(SIGNED_OUT);
    const bob = await post({ ...configure, user: 'bob' });
    expect(bob.headers.get('set-cookie')).not.toEqual(cookie);
    expect(await bob.json()).toMatchObject({ user: 'bob' });
    expect((await post({ type: 'signOut' }, cookie)).status).toBe(200);
    expect(stops).toBe(1);
  });

  it('forgets every session when the bridge restarts', async () => {
    const cookie = (await post(configure)).headers.get('set-cookie')!.split(';')[0]!;
    expect(await (await fetch(`${server.url}/api/chat`, { headers: { Cookie: cookie } })).json()).toMatchObject({ user: 'alice' });
    await server.close();
    server = await startWebServer({ port: 0, assetsDir: root, chatServer: 'localhost:7001', now: () => now, createSession: () => { throw new Error('unused'); } });
    expect(await (await fetch(`${server.url}/api/chat`, { headers: { Cookie: cookie } })).json()).toEqual(SIGNED_OUT);
    expect((await post({ type: 'send', convId: 1, body: 'hi', requestKey: crypto.randomUUID() }, cookie)).status).toBe(401);
  });

  it('expires inactive sessions and disposes them before serving a snapshot', async () => {
    const cookie = (await post(configure)).headers.get('set-cookie')!;
    now += 30 * 60 * 1000 + 1;
    expect(await (await fetch(`${server.url}/api/chat`, { headers: { Cookie: cookie } })).json()).toEqual(SIGNED_OUT);
    expect(stops).toBe(1);
  });

  it('rejects cross-origin, cross-site and rebound Host requests before creating sessions', async () => {
    expect((await post(configure, undefined, { Origin: 'https://evil.example' })).status).toBe(403);
    const rebound = await new Promise<number>((resolve, reject) => {
      const req = request(`${server.url}/api/chat`, { headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject);
      req.end();
    });
    expect(rebound).toBe(403);
    expect((await fetch(`${server.url}/api/chat`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
    expect((await fetch(`${server.url}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(configure) })).status).toBe(403);
  });

  it('rejects invalid JSON, remote targets, unsupported content types and oversized bodies', async () => {
    expect((await post({ ...configure, server: 'example.com:7001' })).status).toBe(400);
    expect((await post(configure, undefined, { 'Content-Type': 'text/plain' })).status).toBe(415);
    expect((await fetch(`${server.url}/api/chat`, { method: 'POST', headers: { Origin: server.url, 'Content-Type': 'application/json' }, body: '{' })).status).toBe(400);
    expect((await post({ text: 'x'.repeat(60000) })).status).toBe(413);
  });

  it('caps sessions at eight and closes all clients on shutdown', async () => {
    for (let i = 0; i < 8; i++) expect((await post(configure)).status).toBe(200);
    expect((await post(configure)).status).toBe(429);
    await server.close();
    expect(stops).toBe(8);
  });
});
