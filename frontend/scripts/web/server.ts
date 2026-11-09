import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { WebChatAction } from './actions';
import { attachRelay } from './relay';
import { createWebChatSession, type WebChatSession } from './session';
import { SIGNED_OUT, WebChatSnapshot } from '@shared/web-chat';
import { ConvId } from '@shared/ipc/primitives';
import { ChatServer } from '@shared/ipc/channels/chat';

const TTL = 30 * 60 * 1000;
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export async function startWebServer(options: {
  assetsDir: string; chatServer: string; port?: number; now?: () => number; log?: (event: string, fields: object) => void;
  createSession?: (config: { user: string; server: string }) => WebChatSession;
}) {
  const chatServer = ChatServer.parse(options.chatServer);
  const root = await realpath(options.assetsDir);
  const now = options.now ?? Date.now;
  const sessions = new Map<string, { chat: WebChatSession; touched: number }>();
  let url = '';
  let closed = false;
  function expire() {
    for (const [id, entry] of sessions) if (now() - entry.touched >= TTL) {
      entry.chat.stop();
      sessions.delete(id);
    }
  }
  const timer = setInterval(expire, 60_000);
  timer.unref();
  function json(res: http.ServerResponse, status: number, data: unknown) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  }
  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws://${new URL(url).host}; worker-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`);
    try {
      if (closed || req.headers.host !== new URL(url).host || req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'Local same-origin requests only.');
      const target = new URL(req.url ?? '/', url);
      if (target.origin !== url) throw new HttpError(403, 'Local same-origin requests only.');
      if (target.pathname === '/api/chat') {
        expire();
        const id = /(?:^|;\s*)deskflow_web=([a-f0-9-]{36})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
        const entry = id ? sessions.get(id) : undefined;
        if (entry) entry.touched = now();
        const selected = target.searchParams.get('convId');
        const convId = selected === null ? undefined : ConvId.parse(Number(selected));
        if (req.method === 'GET') {
          json(res, 200, WebChatSnapshot.parse(entry?.chat.snapshot(convId) ?? SIGNED_OUT));
          return;
        }
        if (req.method !== 'POST') throw new HttpError(405, 'Use GET or POST.');
        if (req.headers.origin !== url) throw new HttpError(403, 'Local same-origin requests only.');
        if (req.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') throw new HttpError(415, 'Send JSON.');
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of req) {
          const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
          bytes += data.length;
          if (bytes > 32768) throw new HttpError(413, 'Request too large.');
          chunks.push(data);
        }
        let raw: unknown;
        try { raw = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'Invalid JSON.'); }
        const parsed = WebChatAction.safeParse(raw);
        if (!parsed.success) throw new HttpError(400, 'Invalid chat request. Use a lowercase name and a loopback server.');
        const action = parsed.data;
        if (action.type === 'configure') {
          if (!entry && sessions.size >= 8) throw new HttpError(429, 'Eight browser sessions are already active. Sign out of another session.');
          const chat = (options.createSession ?? createWebChatSession)(action);
          entry?.chat.stop();
          if (id) sessions.delete(id);
          const nextId = randomUUID();
          sessions.set(nextId, { chat, touched: now() });
          res.setHeader('Set-Cookie', `deskflow_web=${nextId}; HttpOnly; SameSite=Strict; Path=/`);
          json(res, 200, WebChatSnapshot.parse(chat.snapshot(convId)));
          return;
        }
        if (action.type === 'signOut') {
          entry?.chat.stop();
          if (id) sessions.delete(id);
          res.setHeader('Set-Cookie', 'deskflow_web=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
          json(res, 200, SIGNED_OUT);
          return;
        }
        if (!entry) throw new HttpError(401, 'Session expired. Sign in again.');
        try {
          if (action.type === 'send') await entry.chat.send({ convId: action.convId, body: action.body, requestKey: action.requestKey });
          else if (!entry.chat.retry(action.clientMsgId)) throw new Error('That message cannot be retried.');
        } catch (error) {
          throw new HttpError(409, error instanceof Error ? error.message : 'Could not send.');
        }
        json(res, 200, WebChatSnapshot.parse(entry.chat.snapshot(convId)));
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Use GET.');
      if (target.pathname === '/api/config') { json(res, 200, { chatServer }); return; }
      let name: string;
      try { name = decodeURIComponent(target.pathname); } catch { throw new HttpError(404, 'Not found.'); }
      if (name === '/') name = '/index.html';
      if (name !== '/index.html' && !name.startsWith('/assets/')) throw new HttpError(404, 'Not found.');
      let file: string;
      try {
        file = await realpath(path.resolve(root, `.${name}`));
        if (!file.startsWith(`${root}${path.sep}`) || !(await stat(file)).isFile()) throw new Error();
      } catch { throw new HttpError(404, 'Not found.'); }
      const data = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (error) {
      if (res.destroyed) return;
      json(res, error instanceof HttpError ? error.status : 400, { error: error instanceof HttpError ? error.message : 'Invalid request.' });
    }
  }
  const server = http.createServer((req, res) => { void handle(req, res); });
  const detachRelay = attachRelay(server, { url: () => url, chatServer, log: options.log });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port ?? 4173, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
  } catch (error) { clearInterval(timer); throw error; }
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback listener.');
  url = `http://127.0.0.1:${address.port}`;
  return {
    url,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      detachRelay();
      for (const entry of sessions.values()) entry.chat.stop();
      sessions.clear();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}
