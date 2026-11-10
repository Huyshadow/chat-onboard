import type http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { ChatAddress } from '@chat/adapters/server/client-core';
import { MAX_FRAME } from '@chat/adapters/server/frame';
import { ChatServer } from '@shared/ipc/channels/chat';

const HIGH_WATER = 4 * MAX_FRAME;

/** The TCP target of a validated loopback `host:port` chat server. */
export function chatServerAddress(server: string): { host: string; port: number } {
  const split = server.lastIndexOf(':');
  const host = server.slice(0, split).toLowerCase() === '[::1]' ? '::1' : '127.0.0.1';
  return { host, port: Number(server.slice(split + 1)) };
}

/** The chat servers of `CHAT_SERVER`: comma-separated loopback `host:port` entries, kept in order (the client
 * starts at a device-specific one and fails over along the list). Throws on an empty list or a bad entry. */
export function parseServerList(raw: string): ChatAddress[] {
  const entries = raw.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
  if (entries.length === 0) throw new Error('CHAT_SERVER lists no chat server');
  return entries.map((entry) => chatServerAddress(ChatServer.parse(entry)));
}

/** Relays raw bytes between `/relay` WebSockets and the one configured chat server. The browser never
 * picks the target: the query string is ignored. Returns a function that detaches the relay. */
export function attachRelay(
  server: http.Server,
  opts: { url: () => string; chatServer: string; log?: (event: string, fields: object) => void; connect?: typeof net.connect },
): () => void {
  const target = chatServerAddress(opts.chatServer);
  const connect = opts.connect ?? net.connect;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME + 4 });

  function refuse(socket: Duplex, reason: string) {
    opts.log?.('chat.relay_rejected', { reason });
    socket.on('error', () => undefined);
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n', () => socket.destroy());
  }

  function pipe(ws: WebSocket) {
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
    const url = opts.url();
    const path = new URL(req.url ?? '/', 'http://relay.invalid').pathname;
    const reason =
      path !== '/relay' ? 'path'
      : req.headers.origin !== url ? 'origin'
      : req.headers.host !== new URL(url).host ? 'host'
      : req.headers['sec-fetch-site'] === 'cross-site' ? 'site'
      : undefined;
    if (reason) { refuse(socket, reason); return; }
    wss.handleUpgrade(req, socket, head, pipe);
  };
  server.on('upgrade', onUpgrade);
  return () => {
    server.off('upgrade', onUpgrade);
    for (const client of wss.clients) client.terminate();
    wss.close();
  };
}
