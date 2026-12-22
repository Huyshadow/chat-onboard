import http from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { createAuthClient, type AuthClient } from '@chat/adapters/auth/auth-client';
import { mediaBaseUrl } from '@chat/adapters/media/base-url';
import type { ChatAddress } from '@chat/adapters/server/client-core';
import { createAuthBridge, DEVICE_COOKIE, REFRESH_COOKIE, type AuthBridge, type BridgeRequest } from './auth-bridge';
import { createDirectoryBridge } from './directory-bridge';
import { createMediaBridge } from './media-bridge';
import { addressKey, attachRelay } from './relay';
import { createSvcProxy } from './svc-proxy';
import { DEFAULT_REACTION_CONFIG, type ReactionConfig } from '@shared/reaction-config';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.json': 'application/json; charset=utf-8', '.webp': 'image/webp', '.png': 'image/png',
};
// Text-like build files shrink a lot on the wire (the Lottie clips about 10x, the ThorVG wasm about 2.5x: pnpm bench:bytes);
// images are compressed already and go as they are.
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.svg', '.json', '.wasm']);
// Vite names every /assets/ file after its content hash, so a name never changes content: the browser may keep it a year.
// The HTML, theme bootstrap and API stay no-store.
const IMMUTABLE = 'public, max-age=31536000, immutable';

/** The encoding to send for an Accept-Encoding header: brotli first, then gzip, else none. */
function encodingFor(accept: string | undefined): 'br' | 'gzip' | null {
  const offered = (accept ?? '').split(',').map((e) => e.split(';')[0]!.trim().toLowerCase());
  if (offered.includes('br')) return 'br';
  if (offered.includes('gzip')) return 'gzip';
  return null;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const MAX_BODY = 8 * 1024;

function cookiesOf(header: string | undefined): Map<string, string> {
  const jar = new Map<string, string>();
  for (const part of (header ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0) jar.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
  }
  return jar;
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  if (!/^application\/json(;|$)/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Send JSON.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'Request too large.');
    chunks.push(chunk as Buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'Invalid request.'); }
}

export async function startWebServer(options: {
  assetsDir: string; chatServers: ChatAddress[]; authUrl: string; port?: number;
  /** REACTION_* from .env, handed to the page in /api/config (default: DEFAULT_REACTION_CONFIG). */
  reaction?: ReactionConfig;
  /** Test seam: the account-service client. */
  createAuth?: (baseUrl: string) => AuthClient;
  /** Test seam: the `fetch` the directory routes use to reach the account service. */
  directoryFetch?: typeof fetch;
  /** The loopback media service; unset or anything but a loopback address turns the media routes off (503). */
  mediaUrl?: string;
  /** Test seam: the `fetch` the media routes use to reach the media service. */
  mediaFetch?: typeof fetch;
  log?: (event: string, fields: object) => void;
  /** Test harness only: the observe collector's origin (CHAT_OBSERVE=1), added to connect-src so the page may post its events there. */
  observeOrigin?: string;
  /** DESKFLOW_PUBLIC_URL: the origin a tunnel serves this page on (e.g. https://chat.example.com), accepted beside the loopback one. */
  publicUrl?: string;
  /** The desktop app's pass-through (see `createSvcProxy`): the account service and core's HTTP; unset serves no /svc route. */
  svc?: { auth: string; core: string; observe?: string };
}) {
  if (options.chatServers.length === 0) throw new Error('At least one chat server is required.');
  const chatServers = options.chatServers.map(addressKey);
  const bridge: AuthBridge = createAuthBridge({ auth: (options.createAuth ?? ((baseUrl) => createAuthClient({ baseUrl })))(options.authUrl) });
  const directory = createDirectoryBridge({ bridge, baseUrl: options.authUrl, fetch: options.directoryFetch });
  const media = createMediaBridge({ bridge, base: mediaBaseUrl(options.mediaUrl), fetch: options.mediaFetch });
  const root = await realpath(options.assetsDir);
  // Each build file is compressed once per encoding and kept: the files do not change while the server runs.
  const compressed = new Map<string, Buffer>();
  const compress = (file: string, encoding: 'br' | 'gzip', data: Buffer) => {
    const key = `${encoding}:${file}`;
    let out = compressed.get(key);
    if (!out) {
      out = encoding === 'br' ? brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_SIZE_HINT]: data.length } }) : gzipSync(data, { level: 9 });
      compressed.set(key, out);
    }
    return out;
  };
  const svc = options.svc ? createSvcProxy(options.svc) : null;
  let url = '';
  let closed = false;
  const publicOrigin = options.publicUrl ? new URL(options.publicUrl).origin : undefined;
  /** The origins this page is served on; a request's Host picks its own, and every check below compares against that one. */
  const origins = () => publicOrigin ? [url, publicOrigin] : [url];
  const originFor = (host: string | undefined) => origins().find((o) => new URL(o).host === host);
  function json(res: http.ServerResponse, status: number, data: unknown) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  }
  /** The page's four auth calls. Cookies never reach script (HttpOnly); a POST must come from this origin. */
  async function authRoute(req: http.IncomingMessage, res: http.ServerResponse, name: string) {
    const route = name.slice('/api/auth/'.length);
    const get = route === 'session';
    if (!get && route !== 'login' && route !== 'token' && route !== 'logout') throw new HttpError(404, 'Not found.');
    if (req.method !== (get ? 'GET' : 'POST')) throw new HttpError(405, get ? 'Use GET.' : 'Use POST.');
    if (!get && req.headers.origin !== originFor(req.headers.host)) throw new HttpError(403, 'Local same-origin requests only.');
    const jar = cookiesOf(req.headers.cookie);
    const request: BridgeRequest = { refresh: jar.get(REFRESH_COOKIE) || null, device: jar.get(DEVICE_COOKIE) || null, body: route === 'login' ? await readJson(req) : undefined };
    const reply = await bridge[route](request);
    if (reply.cookies.length > 0) res.setHeader('Set-Cookie', reply.cookies);
    json(res, reply.status, reply.body);
  }
  /** The page's directory calls: fixed routes, each answered from a fixed upstream path (see `createDirectoryBridge`). */
  async function directoryRoute(req: http.IncomingMessage, res: http.ServerResponse, target: URL) {
    const route = target.pathname.slice('/api/directory/'.length);
    if (route !== 'users' && route !== 'conversations' && route !== 'presence') throw new HttpError(404, 'Not found.');
    const methods = route === 'conversations' ? ['GET', 'POST'] : ['GET'];
    if (!methods.includes(req.method ?? '')) throw new HttpError(405, route === 'conversations' ? 'Use GET or POST.' : 'Use GET.');
    const post = req.method === 'POST';
    if (post && req.headers.origin !== originFor(req.headers.host)) throw new HttpError(403, 'Local same-origin requests only.');
    const jar = cookiesOf(req.headers.cookie);
    const request: BridgeRequest = { refresh: jar.get(REFRESH_COOKIE) || null, device: jar.get(DEVICE_COOKIE) || null, body: post ? await readJson(req) : undefined };
    const reply = route === 'users'
      ? await directory.users(request, { q: target.searchParams.get('q'), limit: target.searchParams.get('limit') })
      : route === 'presence'
        ? await directory.presence(request, { users: target.searchParams.get('users') })
        : await (post ? directory.create(request) : directory.conversations(request));
    if (reply.cookies.length > 0) res.setHeader('Set-Cookie', reply.cookies);
    json(res, reply.status, reply.body);
  }
  /** The page's media calls (see `createMediaBridge`); a write must come from this origin, as for the other API routes. */
  async function mediaRoute(req: http.IncomingMessage, res: http.ServerResponse, target: URL) {
    if (req.method !== 'GET' && req.headers.origin !== originFor(req.headers.host)) throw new HttpError(403, 'Local same-origin requests only.');
    const jar = cookiesOf(req.headers.cookie);
    await media.handle(req, res, target, { refresh: jar.get(REFRESH_COOKIE) || null, device: jar.get(DEVICE_COOKIE) || null });
  }
  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const origin = originFor(req.headers.host);
    res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; connect-src 'self' ${(origin ?? url).replace(/^http/, 'ws')}${options.observeOrigin ? ` ${options.observeOrigin}` : ''}; worker-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`);
    try {
      if (closed || !origin) throw new HttpError(403, 'Local same-origin requests only.');
      const target = new URL(req.url ?? '/', origin);
      if (target.origin !== origin) throw new HttpError(403, 'Local same-origin requests only.');
      /** A link on another site (Zalo web, Slack, Gmail) opens the page itself; every other cross-site request stays refused. */
      const linkOpen = (req.method === 'GET' || req.method === 'HEAD') && req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document' && (target.pathname === '/' || target.pathname === '/index.html');
      if (req.headers['sec-fetch-site'] === 'cross-site' && !linkOpen) throw new HttpError(403, 'Local same-origin requests only.');
      if (svc?.(req, res, target)) return;
      if (target.pathname.startsWith('/api/auth/')) { await authRoute(req, res, target.pathname); return; }
      if (target.pathname.startsWith('/api/directory/')) { await directoryRoute(req, res, target); return; }
      if (target.pathname === '/api/media' || target.pathname.startsWith('/api/media/')) { await mediaRoute(req, res, target); return; }
      if (target.pathname === '/api/difference' || target.pathname === '/api/history' || target.pathname === '/api/reacts' || target.pathname.startsWith('/api/reacts/')) {
        const jar = cookiesOf(req.headers.cookie);
        await media.handleSync(req, res, target, { refresh: jar.get(REFRESH_COOKIE) || null, device: jar.get(DEVICE_COOKIE) || null });
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Use GET.');
      if (target.pathname === '/api/config') { json(res, 200, { chatServers, reaction: options.reaction ?? DEFAULT_REACTION_CONFIG }); return; }
      let name: string;
      try { name = decodeURIComponent(target.pathname); } catch { throw new HttpError(404, 'Not found.'); }
      if (name === '/') name = '/index.html';
      if (name !== '/index.html' && name !== '/theme-init.js' && !name.startsWith('/assets/')) throw new HttpError(404, 'Not found.');
      let file: string;
      try {
        file = await realpath(path.resolve(root, `.${name}`));
        if (!file.startsWith(`${root}${path.sep}`) || !(await stat(file)).isFile()) throw new Error();
      } catch { throw new HttpError(404, 'Not found.'); }
      const data = await readFile(file);
      const ext = path.extname(file);
      const headers: Record<string, string> = { 'Content-Type': MIME[ext] ?? 'application/octet-stream' };
      if (name.startsWith('/assets/')) headers['Cache-Control'] = IMMUTABLE;
      let body: Buffer = data;
      if (COMPRESSIBLE.has(ext)) {
        headers.Vary = 'Accept-Encoding';
        const encoding = encodingFor(req.headers['accept-encoding']);
        if (encoding) {
          body = compress(file, encoding, data);
          headers['Content-Encoding'] = encoding;
        }
      }
      res.writeHead(200, headers);
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch (error) {
      if (res.destroyed) return;
      json(res, error instanceof HttpError ? error.status : 400, { error: error instanceof HttpError ? error.message : 'Invalid request.' });
    }
  }
  const server = http.createServer((req, res) => { void handle(req, res); });
  const detachRelay = attachRelay(server, { origins, servers: options.chatServers, log: options.log });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 4173, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback listener.');
  url = `http://127.0.0.1:${address.port}`;
  return {
    url,
    async close() {
      if (closed) return;
      closed = true;
      detachRelay();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}
