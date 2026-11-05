import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { realScheduler } from '../../../src/platform/scheduler';
import { rng } from '../chat-model-server';
import type { AckFrame, RejectFrame, WireOp } from './contract';
import type { Actor, SpecCore } from './spec-core';
import { createSpecServer, type SpecServer } from './spec-server';

export interface SpecWsServer {
  url: string;
  assetBaseUrl: string;
  core: SpecCore;
  connections(): Actor[];
  // Recorded at socket receive time, before any injected latency.
  arrivals(deviceId: string): { type: string; at: number }[];
  inject(actor: Actor, op: WireOp): AckFrame | RejectFrame;
  failFetch(nth: number): void;
  close(): Promise<void>;
}

export interface SpecWsServerOptions {
  port?: number;
  catalog: string[];
  oneWayMs?: number;
  jitterMs?: number;
  seed?: number;
}

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8" viewBox="0 0 8 8"><rect width="8" height="8" fill="#888"/></svg>';

export async function startSpecWsServer(o: SpecWsServerOptions): Promise<SpecWsServer> {
  const server: SpecServer = createSpecServer({
    random: rng(o.seed ?? 1),
    schedule: realScheduler,
    now: Date.now,
    oneWayMs: o.oneWayMs ?? 0,
    jitterMs: o.jitterMs ?? 0,
    catalog: o.catalog,
  });
  const catalog = new Set(o.catalog);
  const sockets = new Map<WebSocket, Actor>();
  const arrivalLog = new Map<string, { type: string; at: number }[]>();

  const httpServer = http.createServer((req, res) => {
    const match = /^\/frames\/([^/]+)\.svg$/.exec(new URL(req.url ?? '/', 'http://localhost').pathname);
    const id = match?.[1] ? decodeURIComponent(match[1]) : undefined;
    if (req.method === 'GET' && id !== undefined && catalog.has(id)) {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      res.end(SVG);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server: httpServer });

  wss.on('connection', (socket, req) => {
    const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const userId = params.get('user');
    const deviceId = params.get('device');
    if (!userId || !deviceId) {
      socket.close(1008, 'user and device required');
      return;
    }
    const actor: Actor = { userId, deviceId };
    sockets.set(socket, actor);
    const reply = (frame: unknown) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame));
    };
    const link = server.connect(actor, reply, () => socket.close());
    socket.on('close', () => {
      sockets.delete(socket);
      link.close();
    });
    socket.on('message', (data) => {
      let msg: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(String(data));
        if (typeof parsed !== 'object' || parsed === null) return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      const type = String(msg.type);
      const log = arrivalLog.get(deviceId) ?? [];
      log.push({ type, at: Date.now() });
      arrivalLog.set(deviceId, log);

      const reqId = msg.req_id;
      if (type === 'FETCH_EVENTS') {
        server.fetchEvents(
          actor,
          {
            convId: String(msg.conversation_id),
            after: Number(msg.after),
            through: Number(msg.through),
            limit: Number(msg.limit),
          },
          (r) =>
            reply(
              r.ok
                ? { type: 'FETCH_EVENTS_OK', req_id: reqId, events: r.events, high_water: String(r.highWater) }
                : { type: 'FETCH_FAILED', req_id: reqId },
            ),
        );
      } else if (type === 'FETCH_MESSAGE') {
        server.fetchMessage(actor, { convId: String(msg.conversation_id), seq: Number(msg.message_seq) }, (r) =>
          reply(
            r.ok
              ? { type: 'FETCH_MESSAGE_OK', req_id: reqId, frame_asset_id: r.frameId, frame_revision: String(r.revision) }
              : { type: 'FETCH_FAILED', req_id: reqId },
          ),
        );
      } else {
        link.send(msg as unknown as WireOp);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(o.port ?? 0, '127.0.0.1', resolve);
  });
  const port = (httpServer.address() as AddressInfo).port;

  let closing: Promise<void> | undefined;
  return {
    url: `ws://127.0.0.1:${port}/`,
    assetBaseUrl: `http://127.0.0.1:${port}/frames/`,
    core: server.core,
    connections: () => [...sockets.values()],
    arrivals: (deviceId) => [...(arrivalLog.get(deviceId) ?? [])],
    inject: (actor, op) => server.inject(actor, op),
    failFetch: (nth) => server.failFetch(nth),
    close() {
      closing ??= (async () => {
        for (const socket of wss.clients) socket.terminate();
        await new Promise<void>((resolve, reject) => wss.close((e) => (e ? reject(e) : resolve())));
        httpServer.closeAllConnections();
        await new Promise<void>((resolve, reject) => httpServer.close((e) => (e ? reject(e) : resolve())));
      })();
      return closing;
    },
  };
}
