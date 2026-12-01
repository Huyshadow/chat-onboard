import net from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { createChatClient } from '../../../src/chat/adapters/server/client';
import { startIndex } from '../../../src/chat/adapters/server/client-core';
import { createEngine } from '../../../src/chat/adapters/server/engine';
import { encodeFrame, FrameDecoder, FrameType } from '../../../src/chat/adapters/server/frame';

afterEach(() => vi.useRealTimers());

function fixture() {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const sockets: net.Socket[] = [];
  const dialTimes: number[] = [];
  let handshakes = 0;
  const client = createChatClient({
    servers: [{ host: '127.0.0.1', port: 7001 }], getToken: async () => 'tok', user: 'bob', device: 'phone',
    engine: createEngine({ user: 'bob', send: () => undefined, applyUpdates: async () => undefined, difference: () => null, persistState: () => undefined, changed: () => undefined, phase: () => undefined }),
    random: () => 0.999,
    pingMs: 1_000_000,
    connect: () => {
      const socket = new net.Socket();
      vi.spyOn(socket, 'write').mockReturnValue(true);
      sockets.push(socket);
      dialTimes.push(Date.now());
      return socket;
    },
    onState: (state) => { if (state === 'syncing') handshakes++; },
  });
  function hello(socket: net.Socket) {
    socket.emit('connect');
    socket.emit('data', encodeFrame(FrameType.HelloOK, { node: 'cs-1', server_ts: 1 }));
  }
  client.start();
  const settle = () => vi.advanceTimersByTimeAsync(0);
  return { client, sockets, settle, dialTimes, hello, handshakes: () => handshakes,
    close: () => { client.stop(); for (const s of sockets) s.destroy(); } };
}

it('reconnects within two seconds of an eight-second outage after a stable session', async () => {
  const t = fixture();
  try {
    await t.settle();
    t.hello(t.sockets[0]!);
    await vi.advanceTimersByTimeAsync(30_000);
    const lostAt = Date.now();
    t.sockets[0]!.emit('close');
    let handled = 1;
    for (let i = 0; i < 100 && t.handshakes() < 2; i++) {
      await vi.advanceTimersByTimeAsync(100);
      while (handled < t.sockets.length) {
        const socket = t.sockets[handled++]!;
        if (Date.now() - lostAt >= 8_000) t.hello(socket);
        else socket.emit('close');
      }
    }
    expect(t.handshakes()).toBe(2);
    expect(Date.now() - lostAt).toBeLessThanOrEqual(10_000);
  } finally { t.close(); }
});

it('returns to long backoff when the outage outlasts the recovery window', async () => {
  const t = fixture();
  try {
    await t.settle();
    t.hello(t.sockets[0]!);
    await vi.advanceTimersByTimeAsync(30_000);
    const lostAt = Date.now();
    t.sockets[0]!.emit('close');
    let handled = 1;
    for (let i = 0; i < 700; i++) {
      await vi.advanceTimersByTimeAsync(100);
      while (handled < t.sockets.length) t.sockets[handled++]!.emit('close');
    }
    const late = t.dialTimes.filter((at) => at - lostAt > 35_000);
    expect(late.length).toBeGreaterThan(1);
    expect(late.slice(1).every((at, i) => at - late[i]! > 2_000)).toBe(true);
  } finally { t.close(); }
});

// ---- server list, failover and tokens -------------------------------------------------------

type Opts = { servers?: { host: string; port: number }[]; device?: string; getToken?: () => Promise<string> };

function listFixture(o: Opts = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const servers = o.servers ?? [{ host: '127.0.0.1', port: 7001 }, { host: '127.0.0.1', port: 7002 }, { host: '127.0.0.1', port: 7003 }];
  const dials: { port: number; socket: net.Socket; sent: { type: number; payload: unknown }[] }[] = [];
  const states: string[] = [];
  let tokens = 0;
  const client = createChatClient({
    servers, user: 'bob', device: o.device ?? 'phone',
    getToken: o.getToken ?? (async () => `tok-${++tokens}`),
    engine: createEngine({ user: 'bob', send: () => undefined, applyUpdates: async () => undefined, difference: () => null, persistState: () => undefined, changed: () => undefined, phase: () => undefined }),
    random: () => 0.999,
    pingMs: 1_000_000,
    connect: (port) => {
      const socket = new net.Socket();
      const sent: { type: number; payload: unknown }[] = [];
      const decoder = new FrameDecoder();
      vi.spyOn(socket, 'write').mockImplementation(((bytes: Uint8Array) => {
        for (const f of decoder.push(bytes)) sent.push({ type: f.type, payload: f.payload });
        return true;
      }) as never);
      dials.push({ port, socket, sent });
      return socket;
    },
    onState: (state) => states.push(state),
  });
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const hello = (i: number) => {
    dials[i]!.socket.emit('connect');
    dials[i]!.socket.emit('data', encodeFrame(FrameType.HelloOK, { node: 'cs-1', server_ts: 1 }));
  };
  const error = (i: number, code: string) => dials[i]!.socket.emit('data', encodeFrame(FrameType.Error, { code }));
  client.start();
  return { client, servers, dials, states, settle, hello, error,
    close: () => { client.stop(); for (const d of dials) d.socket.destroy(); } };
}

it('startIndex is FNV-1a 32-bit of the device modulo the server count', () => {
  expect(startIndex('a', 1_000_000_007)).toBe(826_002_199); // FNV-1a("a") = 0xe40c292c
  expect(startIndex('anything', 1)).toBe(0);
});

it('starts at the device hash index', async () => {
  const t = listFixture({ device: 'phone' });
  try {
    await t.settle();
    expect(t.dials[0]!.port).toBe(t.servers[startIndex('phone', 3)]!.port);
  } finally { t.close(); }
});

it('fails over to the next server', async () => {
  const t = listFixture({ device: 'phone' });
  try {
    await t.settle();
    const first = startIndex('phone', 3);
    t.dials[0]!.socket.emit('close');
    await t.settle();
    expect(t.dials[1]!.port).toBe(t.servers[(first + 1) % 3]!.port);
  } finally { t.close(); }
});

it('full pass of failures backs off then reconnects', async () => {
  const t = listFixture({ servers: [{ host: '127.0.0.1', port: 7001 }, { host: '127.0.0.1', port: 7002 }], device: 'phone' });
  try {
    await t.settle();
    t.dials[0]!.socket.emit('close');
    await t.settle();
    t.dials[1]!.socket.emit('close');
    await t.settle();
    expect(t.dials).toHaveLength(2); // a whole pass failed: now we wait
    await vi.advanceTimersByTimeAsync(500);
    expect(t.dials).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(600);
    expect(t.dials).toHaveLength(3);
    t.dials[2]!.socket.emit('close'); // the first of the next pass fails too, then the other server answers
    await t.settle();
    t.hello(3);
    await t.settle();
    expect(t.states).toContain('syncing');
    expect(t.states).not.toContain('signedOut');
  } finally { t.close(); }
});

it('sends token in HELLO and asks for a fresh one per dial', async () => {
  const t = listFixture();
  try {
    await t.settle();
    t.dials[0]!.socket.emit('connect');
    expect(t.dials[0]!.sent[0]).toEqual({ type: FrameType.Hello, payload: { v: 10, user: 'bob', device: 'phone', token: 'tok-1', pts: 0 } });
    t.dials[0]!.socket.emit('close');
    await t.settle();
    t.dials[1]!.socket.emit('connect');
    expect((t.dials[1]!.sent[0]!.payload as { token: string }).token).toBe('tok-2');
  } finally { t.close(); }
});

it('token_expired reconnects without backoff', async () => {
  const t = listFixture();
  try {
    await t.settle();
    t.hello(0);
    t.error(0, 'token_expired');
    await t.settle();
    expect(t.dials).toHaveLength(2);
    expect(t.dials[1]!.port).toBe(t.dials[0]!.port); // same server, a fresh token
    t.dials[1]!.socket.emit('connect');
    expect((t.dials[1]!.sent[0]!.payload as { token: string }).token).toBe('tok-2');
    expect(t.states).not.toContain('signedOut');
  } finally { t.close(); }
});

it.each(['session_revoked', 'unauthenticated'])('%s stops and reports signedOut', async (code) => {
  const t = listFixture();
  try {
    await t.settle();
    t.hello(0);
    t.error(0, code);
    await t.settle();
    expect(t.states.at(-1)).toBe('signedOut');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.dials).toHaveLength(1);
  } finally { t.close(); }
});

it('getToken session_ended reports signedOut; any other rejection is just a failed connect', async () => {
  const ended = listFixture({ getToken: async () => { throw Object.assign(new Error('ended'), { code: 'session_ended' }); } });
  try {
    await ended.settle();
    expect(ended.states.at(-1)).toBe('signedOut');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ended.dials).toHaveLength(0);
  } finally { ended.close(); }

  let calls = 0;
  const flaky = listFixture({ getToken: async () => { if (++calls === 1) throw Object.assign(new Error('down'), { code: 'unavailable' }); return 'tok'; } });
  try {
    await flaky.settle();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(flaky.dials.length).toBeGreaterThan(0);
    expect(flaky.states).not.toContain('signedOut');
  } finally { flaky.close(); }
});
