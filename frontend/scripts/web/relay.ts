import type http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { MAX_FRAME } from '@chat/adapters/server/frame';
import type { ChatAddress } from '@chat/adapters/server/client-core';
import { chatServerAddress, parseServerList } from '@chat/adapters/server/server-list';

const HIGH_WATER = 4 * MAX_FRAME;

export { chatServerAddress, parseServerList };

/** `host:port` as the config lists it and the Worker echoes it back in `?server=` (IPv6 in brackets). */
export const addressKey = (a: ChatAddress): string => `${a.host.includes(':') ? `[${a.host}]` : a.host}:${a.port}`;

/** Relays raw bytes between `/relay` WebSockets and the configured chat servers. The browser never names a
 * target of its own: `?server=host:port` must be one of the configured entries (it selects the one to fail
 * over to), and without it the first is used. Returns a function that detaches the relay. */
export function attachRelay(
  server: http.Server,
  opts: { origins: () => string[]; servers: ChatAddress[]; log?: (event: string, fields: object) => void; connect?: typeof net.connect },
): () => void {
  const byKey = new Map(opts.servers.map((a) => [addressKey(a), a]));
  const connect = opts.connect ?? net.connect;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME + 4 });

  function refuse(socket: Duplex, reason: string) {
    opts.log?.('chat.relay_rejected', { reason });
    socket.on('error', () => undefined);
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n', () => socket.destroy());
  }

  function pipe(ws: WebSocket, target: ChatAddress) {
    const tcp = connect({ host: target.host, port: target.port });

    // Browser → TCP: while the socket is full, hold the rest here and stop reading the WebSocket.
    const queue: Uint8Array[] = [];
    let blocked = false;
    const write = (chunk: Uint8Array) => {
      if (blocked) { queue.push(chunk); return; }
      if (!tcp.write(chunk)) { blocked = true; ws.pause(); }
    };
    tcp.on('drain', () => {
      blocked = false;
      while (!blocked && queue.length > 0) write(queue.shift()!);
      if (!blocked) ws.resume();
    });
    ws.on('message', (data, isBinary) => {
      if (!isBinary || !Buffer.isBuffer(data)) { ws.close(1003, 'binary frames only'); return; }
      write(data);
    });

    // TCP → browser: stop reading the socket while too many bytes are still waiting to be flushed.
    let inflight = 0;
    let paused = false;
    tcp.on('data', (chunk: Buffer) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      inflight += chunk.length;
      ws.send(chunk, { binary: true }, () => {
        inflight -= chunk.length;
        if (paused && inflight <= HIGH_WATER / 2) { paused = false; tcp.resume(); }
      });
      if (!paused && inflight > HIGH_WATER) { paused = true; tcp.pause(); }
    });

    tcp.on('error', () => undefined);
    tcp.on('close', () => { if (ws.readyState === WebSocket.OPEN) ws.close(1000); });
    ws.on('error', () => { tcp.destroy(); });
    ws.on('close', () => { tcp.destroy(); });
  }

  const onUpgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = opts.origins().find((o) => new URL(o).host === req.headers.host);
    const parsed = new URL(req.url ?? '/', 'http://relay.invalid');
    const wanted = parsed.searchParams.get('server');
    const target = wanted === null ? opts.servers[0] : byKey.get(wanted);
    const reason =
      parsed.pathname !== '/relay' ? 'path'
      : url === undefined ? 'host'
      // No Origin at all is the desktop app (a browser always sends one); it signs in on the chat protocol, not with a cookie.
      : req.headers.origin !== undefined && req.headers.origin !== url ? 'origin'
      : req.headers['sec-fetch-site'] === 'cross-site' ? 'site'
      : target === undefined ? 'target'
      : undefined;
    if (reason || !target) { refuse(socket, reason ?? 'target'); return; }
    wss.handleUpgrade(req, socket, head, (ws) => pipe(ws, target));
  };
  server.on('upgrade', onUpgrade);
  return () => {
    server.off('upgrade', onUpgrade);
    for (const client of wss.clients) client.terminate();
    wss.close();
  };
}
