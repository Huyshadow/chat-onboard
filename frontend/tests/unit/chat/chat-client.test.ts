import { listen } from '../../helpers/listen';
import type net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatClient as realChatClient, type ClientOptions, type ConnState } from '../../../src/chat/adapters/server/client';
import { createEngine } from '../../../src/chat/adapters/server/engine';
import { encodeFrame, FrameDecoder, FrameType, type Frame } from '../../../src/chat/adapters/server/frame';
import type { StoredMessage } from '../../../src/shared/ipc/dal';
import { fakeServer as socketServer } from '../../helpers/fake-cs';
import type { DifferencePort, EnginePhase } from '../../../src/chat/application/chat-engine';
import { createTestNet } from '../../helpers/test-net';

const transport = createTestNet();
const createChatClient = (opts: ClientOptions) => realChatClient({ connect: transport.connect, ...opts });
const fakeServer = (node: string, history: Parameters<typeof socketServer>[1]) => socketServer(node, history, { createServer: transport.createServer });

const until = async (check: () => boolean, ms = 3_000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

/** `server()` is the fake CS the client talks to now: getDifference goes to its log (over HTTP in the app). */
function startClient(port: number, server: () => { difference: DifferencePort }) {
  const states: [ConnState | EnginePhase, string | null][] = [];
  const persisted: StoredMessage[] = [];
  const engine = createEngine({
    user: 'bob',
    send: (type, payload) => client.send(type, payload),
    applyUpdates: async (page) => { persisted.push(...page.messages); },
    difference: () => server().difference,
    persistState: () => undefined,
    changed: () => undefined,
    phase: (p) => states.push([p, null]),
    random: () => 0,
  });
  const client = createChatClient({
    servers: [{ host: '127.0.0.1', port }],
    getToken: async () => 'tok',
    user: 'bob',
    device: 'deskflow-test',
    engine,
    onState: (s, node) => states.push([s, node]),
    random: () => 0,
  });
  client.start();
  cleanup.push(() => client.stop());
  return { client, engine, states, persisted };
}

describe('chat client against a fake CS', () => {
  it('says HELLO with protocol v6 and pts (v2+ gets session_revoked and token_expired; v4 brings Reaction Framing), syncs history, and goes online on the node it landed on', async () => {
    const server = fakeServer('cs-1', new Map([[1, [{ seq: 1, body: 'hi' }, { seq: 2, body: 'there' }]]]));
    const port = await server.listen();
    cleanup.push(() => server.close());
    const { engine, states } = startClient(port, () => server);
    await until(() => states.some(([s]) => s === 'online'));
    expect(server.received[0]).toEqual({ type: FrameType.Hello, payload: { v: 6, user: 'bob', device: 'deskflow-test', token: 'tok', pts: 0 } });
    expect(states).toContainEqual(['syncing', 'cs-1']);
    expect(engine.convs.get(1)!.cursor).toBe(2);
  });

  it('accepts a v6 multi-item batch and returns the original disposition on resend', async () => {
    const server = fakeServer('cs-1', new Map([[1, []]]));
    const socket = transport.connect(await server.listen(), '127.0.0.1');
    cleanup.push(() => server.close(), () => { socket.destroy(); });
    const decoder = new FrameDecoder();
    const received: Frame[] = [];
    socket.on('data', (chunk) => { received.push(...decoder.push(chunk)); });
    socket.on('connect', () => {
      socket.write(encodeFrame(FrameType.Hello, { v: 6, user: 'bob', device: 'pc', token: 'tok', pts: 0 }));
    });
    await until(() => received.some((f) => f.type === FrameType.HelloOK));
    const batch = { conv_id: 1, items: [{ client_msg_id: 'c-1', body: 'first' }, { client_msg_id: 'c-2', body: 'second' }] };
    socket.write(encodeFrame(FrameType.SendBatch, batch));
    await until(() => received.some((f) => f.type === FrameType.AckBatch));
    const first = received.find((f) => f.type === FrameType.AckBatch)?.payload;
    expect(first).toMatchObject({ conv_id: 1, items: [
      { client_msg_id: 'c-1', status: 'ok', server_id: 1, pts: 1 },
      { client_msg_id: 'c-2', status: 'ok', server_id: 2, pts: 2 },
    ] });
    socket.write(encodeFrame(FrameType.SendBatch, batch));
    await until(() => received.filter((f) => f.type === FrameType.AckBatch).length === 2);
    expect(received.at(-1)?.payload).toMatchObject({ conv_id: 1, items: [
      { client_msg_id: 'c-1', status: 'dup', server_id: 1, pts: 1 },
      { client_msg_id: 'c-2', status: 'dup', server_id: 2, pts: 2 },
    ] });
  });

  it('reconnects after the server dies, catches up with getDifference, and resends what was queued offline', async () => {
    const history = new Map([[1, [{ seq: 1, body: 'hi' }]]]);
    const first = fakeServer('cs-1', history);
    let current = first;
    const port = await first.listen();
    const { engine, states, persisted } = startClient(port, () => current);
    await until(() => states.some(([s]) => s === 'online'));

    await first.close();
    await until(() => states.at(-1)?.[0] === 'offline' || states.at(-1)?.[0] === 'connecting');
    history.get(1)!.push({ seq: 2, body: 'while you were away' });
    void engine.queueSend({ clientMsgId: 'c-1', convId: 1, body: 'queued offline', ts: 1 });

    const second = fakeServer('cs-2', history);
    current = second;
    await second.listen(port);
    cleanup.push(() => second.close());
    await until(() => engine.outbox.size === 0 && engine.convs.get(1)!.cursor === 3);
    expect(states).toContainEqual(['syncing', 'cs-2']);
    expect(second.asked).toEqual([1]);
    // The queued message goes at once on connect (D3), beside the catch-up; each row lands at its own pts.
    expect(persisted.map((m) => m.body).sort()).toEqual(['hi', 'queued offline', 'while you were away']);
    expect(engine.pts).toBe(3);
  });

  it('drops a connection whose server says HELLO_OK twice, so no second ping timer is armed (C13)', async () => {
    const open = new Set<net.Socket>();
    const server = transport.createServer((sock) => {
      open.add(sock);
      sock.on('error', () => undefined);
      sock.once('data', () => {
        sock.write(encodeFrame(FrameType.HelloOK, { node: 'cs-1', server_ts: 1 }));
        sock.write(encodeFrame(FrameType.HelloOK, { node: 'cs-1', server_ts: 1 }));
      });
    });
    await listen(server);
    cleanup.push(() => {
      for (const sock of open) sock.destroy();
      return new Promise<void>((r) => server.close(() => r()));
    });
    const reasons: string[] = [];
    const engine = createEngine({ user: 'b', send: () => undefined, applyUpdates: async () => undefined, difference: () => null, persistState: () => undefined, changed: () => undefined, phase: () => undefined });
    const client = createChatClient({
      servers: [{ host: '127.0.0.1', port: (server.address() as net.AddressInfo).port }],
      getToken: async () => 'tok',
      user: 'b',
      device: 'd',
      engine,
      onState: () => undefined,
      onProtocolError: (r) => reasons.push(r),
      random: () => 0.5,
    });
    client.start();
    cleanup.push(() => client.stop());
    await until(() => reasons.length > 0);
    expect(reasons[0]).toBe('second HELLO_OK');
  });

  it('drops a server that trickles a frame it never finishes, instead of counting each byte as life (S8)', async () => {
    const open = new Set<net.Socket>();
    const timers: NodeJS.Timeout[] = [];
    const server = transport.createServer((sock) => {
      open.add(sock);
      sock.on('error', () => undefined);
      sock.once('data', () => {
        sock.write(encodeFrame(FrameType.HelloOK, { node: 'cs-1', server_ts: 1 }));
        const header = Buffer.alloc(5);
        header.writeUInt32BE(1_000);
        header[4] = FrameType.Deliver;
        sock.write(header);
        timers.push(setInterval(() => sock.writable && sock.write('x'), 20));
      });
    });
    await listen(server);
    cleanup.push(() => {
      for (const t of timers) clearInterval(t);
      for (const sock of open) sock.destroy();
      return new Promise<void>((r) => server.close(() => r()));
    });
    const reasons: string[] = [];
    const engine = createEngine({ user: 'b', send: () => undefined, applyUpdates: async () => undefined, difference: () => null, persistState: () => undefined, changed: () => undefined, phase: () => undefined });
    const client = createChatClient({
      servers: [{ host: '127.0.0.1', port: (server.address() as net.AddressInfo).port }],
      getToken: async () => 'tok',
      user: 'b',
      device: 'd',
      engine,
      onState: () => undefined,
      onProtocolError: (r) => reasons.push(r),
      random: () => 0.5,
      pingMs: 50,
      deadMs: 300,
    });
    client.start();
    cleanup.push(() => client.stop());
    await until(() => reasons.length > 0);
    expect(reasons[0]).toBe('no frames from server');
  });

  it('drops the connection on a frame header it must not trust', async () => {
    const open = new Set<net.Socket>();
    const server = transport.createServer((sock) => {
      open.add(sock);
      sock.on('error', () => undefined);
      const header = Buffer.alloc(4);
      header.writeUInt32BE(2 ** 30);
      sock.write(header);
    });
    await listen(server);
    cleanup.push(() => {
      for (const sock of open) sock.destroy();
      return new Promise<void>((r) => server.close(() => r()));
    });
    const reasons: string[] = [];
    const engine = createEngine({ user: 'b', send: () => undefined, applyUpdates: async () => undefined, difference: () => null, persistState: () => undefined, changed: () => undefined, phase: () => undefined });
    const client = createChatClient({
      servers: [{ host: '127.0.0.1', port: (server.address() as net.AddressInfo).port }],
      getToken: async () => 'tok',
      user: 'b',
      device: 'd',
      engine,
      onState: () => undefined,
      onProtocolError: (r) => reasons.push(r),
      random: () => 0.5,
    });
    client.start();
    cleanup.push(() => client.stop());
    await until(() => reasons.length > 0);
    expect(reasons[0]).toMatch(/bad frame length/);
  });
});

describe('chat client against the fake CS: failures the real CS produces', () => {
  it('recovers when getDifference during catch-up fails with a retryable error', async () => {
    const server = fakeServer('cs-1', new Map([[1, [{ seq: 1, body: 'hi' }]]]));
    server.failNext.add('difference');
    const port = await server.listen();
    cleanup.push(() => server.close());
    const { engine, states } = startClient(port, () => server);
    await until(() => states.some(([s]) => s === 'online'), 5_000);
    expect(engine.convs.get(1)!.cursor).toBe(1);
  });

  it('ignores a MSG_BATCH that arrives before HELLO_OK instead of dropping the connection', async () => {
    const reasons: string[] = [];
    const server = transport.createServer((sock) => {
      sock.on('error', () => undefined);
      sock.once('data', () => {
        sock.write(encodeFrame(FrameType.MsgBatch, { updates: [{ pts: 1, pts_count: 1, kind: 'message', conv_id: 1, server_id: 1, message: { conv_id: 1, server_id: 1, server_msg_id: 's', sender: 'alice', body: 'early', ts: 1 } }] }));
        sock.write(encodeFrame(FrameType.HelloOK, { node: 'cs-1', server_ts: 1 }));
      });
    });
    await listen(server);
    cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
    const states: string[] = [];
    const engine = (await import('../../../src/chat/adapters/server/engine')).createEngine({ user: 'b', send: () => undefined, applyUpdates: async () => undefined, difference: () => null, persistState: async () => true, changed: () => undefined, phase: () => undefined });
    const client = createChatClient({
      servers: [{ host: '127.0.0.1', port: (server.address() as net.AddressInfo).port }],
      getToken: async () => 'tok',
      user: 'b',
      device: 'd',
      engine,
      onState: (s) => states.push(s),
      onProtocolError: (r) => reasons.push(r),
    });
    client.start();
    cleanup.push(() => client.stop());
    await until(() => states.includes('syncing'));
    expect(reasons).toEqual([]);
  });
});

const quietEngine = () => createEngine({ user: 'b', send: () => undefined, applyUpdates: async () => undefined, difference: () => null, persistState: () => undefined, changed: () => undefined, phase: () => undefined });

async function rawServer(onConnection: (sock: net.Socket, n: number) => void) {
  const open = new Set<net.Socket>();
  let n = 0;
  const server = transport.createServer((sock) => {
    open.add(sock);
    sock.on('error', () => undefined);
    sock.on('close', () => open.delete(sock));
    onConnection(sock, ++n);
  });
  await listen(server);
  cleanup.push(() => {
    for (const sock of open) sock.destroy();
    return new Promise<void>((r) => server.close(() => r()));
  });
  return { port: (server.address() as net.AddressInfo).port, connections: () => n };
}

describe('chat client timers', () => {
  it('drops a server that accepts the connection but never answers HELLO', async () => {
    const server = await rawServer(() => undefined);
    const reasons: string[] = [];
    const client = createChatClient({ servers: [{ host: '127.0.0.1', port: server.port }], getToken: async () => 'tok', user: 'b', device: 'd', engine: quietEngine(), onState: () => undefined, onProtocolError: (r) => reasons.push(r), helloTimeoutMs: 40, random: () => 0.5 });
    client.start();
    cleanup.push(() => client.stop());
    await until(() => reasons.length > 0);
    expect(reasons[0]).toBe('hello timeout');
  });

  it('restarts the backoff from the first step once a connection has stayed up for stableMs', async () => {
    const server = await rawServer((sock, n) => {
      sock.once('data', () => {
        if (n === 1) return sock.destroy();
        sock.write(encodeFrame(FrameType.HelloOK, { node: 'cs-1', server_ts: 1 }));
        setTimeout(() => sock.destroy(), 120);
      });
    });
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === 500 || ms === 1_000) delays.push(ms);
      return realSetTimeout(fn, ms);
    }) as typeof setTimeout);
    cleanup.push(() => spy.mockRestore());
    const client = createChatClient({ servers: [{ host: '127.0.0.1', port: server.port }], getToken: async () => 'tok', user: 'b', device: 'd', engine: quietEngine(), onState: () => undefined, stableMs: 30, random: () => 0.5 });
    client.start();
    cleanup.push(() => client.stop());
    await until(() => delays.length >= 2, 5_000);
    expect(delays.slice(0, 2)).toEqual([500, 500]);
  });
});

describe('chat client reconnectNow', () => {
  it('replaces a live connection at once instead of trusting it', async () => {
    const server = fakeServer('cs-1', new Map([[1, [{ seq: 1, body: 'hi' }]]]));
    const port = await server.listen();
    cleanup.push(() => server.close());
    const { client, states } = startClient(port, () => server);
    await until(() => states.some(([s]) => s === 'online'));
    const before = server.received.filter((r) => r.type === FrameType.Hello).length;
    client.reconnectNow();
    await until(() => server.received.filter((r) => r.type === FrameType.Hello).length === before + 1);
    expect(states.filter(([s]) => s === 'offline')).toHaveLength(1);
  });

  it('skips a pending backoff wait and dials now', async () => {
    const dead = transport.createServer();
    await listen(dead);
    const port = (dead.address() as net.AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const states: ConnState[] = [];
    const client = createChatClient({ servers: [{ host: '127.0.0.1', port }], getToken: async () => 'tok', user: 'b', device: 'd', engine: quietEngine(), onState: (s) => states.push(s), random: () => 0.99 });
    client.start();
    cleanup.push(() => client.stop());
    await until(() => states.at(-1) === 'offline');
    const connecting = states.filter((s) => s === 'connecting').length;
    client.reconnectNow();
    expect(states.filter((s) => s === 'connecting')).toHaveLength(connecting + 1);
  });

  it('does nothing once stopped', async () => {
    const server = fakeServer('cs-1', new Map());
    const port = await server.listen();
    cleanup.push(() => server.close());
    const { client, states } = startClient(port, () => server);
    await until(() => states.some(([s]) => s === 'online'));
    client.stop();
    await until(() => states.at(-1)?.[0] === 'offline');
    const seen = states.length;
    client.reconnectNow();
    await new Promise((r) => setTimeout(r, 50));
    expect(states).toHaveLength(seen);
  });
});
