import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { WireOp } from '../../helpers/reaction/contract';
import { startSpecWsServer, type SpecWsServer } from '../../helpers/reaction/ws-bridge';

interface Client {
  ws: WebSocket;
  frames: Record<string, unknown>[];
  next(type: string): Promise<Record<string, unknown>>;
}

function select(opId: string, seq = '1'): WireOp {
  return {
    schema_version: 1,
    type: 'FRAME_SELECT',
    op_id: opId,
    conversation_id: 'c1',
    message_seq: seq,
    frame_asset_id: 'love@1',
    base_revision: '0',
  };
}

describe('startSpecWsServer', () => {
  let server: SpecWsServer;
  const clients: WebSocket[] = [];

  async function connect(user: string, device: string): Promise<Client> {
    const ws = new WebSocket(`${server.url}?user=${user}&device=${device}`);
    clients.push(ws);
    const frames: Record<string, unknown>[] = [];
    const waiters: { type: string; resolve: (f: Record<string, unknown>) => void }[] = [];
    ws.on('message', (data) => {
      const frame = JSON.parse(String(data)) as Record<string, unknown>;
      const w = waiters.findIndex((x) => x.type === frame.type);
      if (w >= 0) waiters.splice(w, 1)[0]?.resolve(frame);
      else frames.push(frame);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return {
      ws,
      frames,
      next(type) {
        const i = frames.findIndex((f) => f.type === type);
        if (i >= 0) return Promise.resolve(frames.splice(i, 1)[0] as Record<string, unknown>);
        return new Promise((resolve) => waiters.push({ type, resolve }));
      },
    };
  }

  beforeEach(async () => {
    server = await startSpecWsServer({ catalog: ['love@1'] });
    server.core.addMember('c1', 'u1');
    server.core.seedMessages('c1', 5);
  });

  afterEach(async () => {
    await server.close();
    clients.length = 0;
  });

  it('ACKs the sender and fans the EVENT out to another device of the conversation', async () => {
    const a = await connect('u1', 'd1');
    const b = await connect('u1', 'd2');
    a.ws.send(JSON.stringify(select('o1')));
    expect(await a.next('ACK')).toMatchObject({ outcome: 'APPLIED', op_id: 'o1' });
    expect(await b.next('EVENT')).toMatchObject({ kind: 'frame_selected', op_id: 'o1' });
  });

  it('rejects a non-member with FORBIDDEN', async () => {
    const x = await connect('u9', 'd9');
    x.ws.send(JSON.stringify(select('o1')));
    expect(await x.next('REJECT')).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('answers FETCH_EVENTS, FETCH_MESSAGE and a failed fetch', async () => {
    const a = await connect('u1', 'd1');
    a.ws.send(JSON.stringify({ type: 'FETCH_EVENTS', req_id: 'r1', conversation_id: 'c1', after: '0', through: '5', limit: 3 }));
    const page = await a.next('FETCH_EVENTS_OK');
    expect(page.req_id).toBe('r1');
    expect((page.events as unknown[]).length).toBe(3);
    expect(page.high_water).toBe('5');

    a.ws.send(JSON.stringify(select('o1')));
    await a.next('ACK');
    a.ws.send(JSON.stringify({ type: 'FETCH_MESSAGE', req_id: 'r2', conversation_id: 'c1', message_seq: '1' }));
    expect(await a.next('FETCH_MESSAGE_OK')).toEqual({
      type: 'FETCH_MESSAGE_OK',
      req_id: 'r2',
      frame_asset_id: 'love@1',
      frame_revision: '1',
    });
  });

  it('answers FETCH_FAILED when the next fetch is failed', async () => {
    const a = await connect('u1', 'd1');
    server.failFetch(1);
    a.ws.send(JSON.stringify({ type: 'FETCH_EVENTS', req_id: 'r1', conversation_id: 'c1', after: '0', through: '5', limit: 3 }));
    expect(await a.next('FETCH_FAILED')).toEqual({ type: 'FETCH_FAILED', req_id: 'r1' });
  });

  it('records arrivals per device in order, ignoring unparseable text', async () => {
    const a = await connect('u1', 'd1');
    const before = Date.now();
    a.ws.send('not json');
    a.ws.send(JSON.stringify(select('o1')));
    a.ws.send(JSON.stringify({ type: 'FETCH_EVENTS', req_id: 'r1', conversation_id: 'c1', after: '0', through: '5', limit: 3 }));
    await a.next('FETCH_EVENTS_OK');
    const arrivals = server.arrivals('d1');
    expect(arrivals.map((x) => x.type)).toEqual(['FRAME_SELECT', 'FETCH_EVENTS']);
    expect(arrivals[0]?.at).toBeGreaterThanOrEqual(before);
    expect(server.arrivals('d2')).toEqual([]);
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('lists open connections and drops one after its socket closes', async () => {
    const a = await connect('u1', 'd1');
    await connect('u1', 'd2');
    expect(server.connections().map((c) => c.deviceId).sort()).toEqual(['d1', 'd2']);
    const closed = new Promise((resolve) => a.ws.once('close', resolve));
    a.ws.close();
    await closed;
    await new Promise((r) => setTimeout(r, 50));
    expect(server.connections().map((c) => c.deviceId)).toEqual(['d2']);
  });

  it('closes a socket missing user or device with 1008', async () => {
    const ws = new WebSocket(`${server.url}?user=u1`);
    clients.push(ws);
    const code = await new Promise<number>((resolve) => ws.once('close', (c) => resolve(c)));
    expect(code).toBe(1008);
  });

  it('inject produces an EVENT on connected sockets', async () => {
    const a = await connect('u1', 'd1');
    const reply = server.inject({ userId: 'u1', deviceId: 'peer' }, select('p1'));
    expect(reply.type).toBe('ACK');
    expect(await a.next('EVENT')).toMatchObject({ op_id: 'p1' });
  });

  it('serves frame SVGs for catalog ids only', async () => {
    expect(server.assetBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/frames\/$/);
    const ok = await fetch(`${server.assetBaseUrl}love@1.svg`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toContain('image/svg+xml');
    expect(await ok.text()).toContain('<svg');
    const missing = await fetch(`${server.assetBaseUrl}nope@1.svg`);
    expect(missing.status).toBe(404);
  });

  it('close resolves with sockets still open', async () => {
    await connect('u1', 'd1');
    await server.close();
    expect(server.connections()).toEqual([]);
  });
});
