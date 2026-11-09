import http from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { attachRelay } from './relay';
import { ChatServer } from '@shared/ipc/channels/chat';

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export async function startWebServer(options: {
  assetsDir: string; chatServer: string; port?: number; log?: (event: string, fields: object) => void;
}) {
  const chatServer = ChatServer.parse(options.chatServer);
  const root = await realpath(options.assetsDir);
  let url = '';
  let closed = false;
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
