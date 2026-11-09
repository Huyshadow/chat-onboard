import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startWebServer } from '../../../scripts/web/server';

describe('loopback web server', () => {
  let root: string;
  let server: Awaited<ReturnType<typeof startWebServer>>;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'df-web-'));
    await mkdir(path.join(root, 'assets'));
    await writeFile(path.join(root, 'index.html'), '<h1>DeskFlow web</h1>');
    await writeFile(path.join(root, 'assets', 'app.js'), 'export {};');
    server = await startWebServer({ port: 0, assetsDir: root, chatServer: 'localhost:7001' });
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

  it('exposes only the configured chat server', async () => {
    expect(await (await fetch(`${server.url}/api/config`)).json()).toEqual({ chatServer: 'localhost:7001' });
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
