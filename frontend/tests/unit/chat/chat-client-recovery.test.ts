import net from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { createChatClient } from '../../../src/chat/adapters/server/client';
import { createEngine } from '../../../src/chat/adapters/server/engine';
import { encodeFrame, FrameType } from '../../../src/chat/adapters/server/frame';

afterEach(() => vi.useRealTimers());

function fixture() {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const sockets: net.Socket[] = [];
  const dialTimes: number[] = [];
  let handshakes = 0;
  const client = createChatClient({
    host: '127.0.0.1', port: 7001, user: 'bob', device: 'phone',
    engine: createEngine({ user: 'bob', send: () => undefined, persistMessage: () => undefined, persistState: () => undefined, changed: () => undefined, phase: () => undefined }),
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
    socket.emit('data', encodeFrame(FrameType.HelloOK, { node: 'cs-1' }));
  }
  client.start();
  return { client, sockets, dialTimes, hello, handshakes: () => handshakes,
    close: () => { client.stop(); for (const s of sockets) s.destroy(); } };
}

it('reconnects within two seconds of an eight-second outage after a stable session', () => {
  const t = fixture();
  try {
    t.hello(t.sockets[0]!);
    vi.advanceTimersByTime(30_000);
    const lostAt = Date.now();
    t.sockets[0]!.emit('close');
    let handled = 1;
    for (let i = 0; i < 100 && t.handshakes() < 2; i++) {
      vi.advanceTimersByTime(100);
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

it('returns to long backoff when the outage outlasts the recovery window', () => {
  const t = fixture();
  try {
    t.hello(t.sockets[0]!);
    vi.advanceTimersByTime(30_000);
    const lostAt = Date.now();
    t.sockets[0]!.emit('close');
    let handled = 1;
    for (let i = 0; i < 700; i++) {
      vi.advanceTimersByTime(100);
      while (handled < t.sockets.length) t.sockets[handled++]!.emit('close');
    }
    const late = t.dialTimes.filter((at) => at - lostAt > 35_000);
    expect(late.length).toBeGreaterThan(1);
    expect(late.slice(1).every((at, i) => at - late[i]! > 2_000)).toBe(true);
  } finally { t.close(); }
});
