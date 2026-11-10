import { describe, expect, it } from 'vitest';
import { wsConnect } from '../../../src/chat/adapters/server/ws-socket';

class FakeWebSocket extends EventTarget {
  static last: FakeWebSocket;
  binaryType = 'blob';
  readyState = 0;
  sent: Uint8Array[] = [];
  closed = false;

  constructor(readonly url: string) {
    super();
    FakeWebSocket.last = this;
  }

  send(bytes: Uint8Array) { this.sent.push(bytes); }
  close() { this.closed = true; }

  open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
  receive(data: ArrayBuffer) { this.dispatchEvent(Object.assign(new Event('message'), { data })); }
  hangUp() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  fail() { this.dispatchEvent(new Event('error')); }
}

const connect = (url = 'ws://127.0.0.1:1/relay') => wsConnect(url, FakeWebSocket as unknown as typeof WebSocket);

describe('wsConnect', () => {
  it('dials the relay url and names the wanted server in ?server= (the relay decides whether it may)', () => {
    connect('ws://127.0.0.1:5173/relay')(9999, 'example.test');
    expect(FakeWebSocket.last.url).toBe('ws://127.0.0.1:5173/relay?server=example.test%3A9999');
    connect('ws://127.0.0.1:5173/relay')(7002, '::1');
    expect(new URL(FakeWebSocket.last.url).searchParams.get('server')).toBe('[::1]:7002');
    expect(FakeWebSocket.last.binaryType).toBe('arraybuffer');
  });

  it('maps open to connect and delivers messages as Uint8Array', () => {
    const socket = connect()(1, 'h');
    const events: string[] = [];
    const chunks: Uint8Array[] = [];
    socket.on('connect', () => events.push('connect'));
    socket.on('data', (bytes) => chunks.push(bytes));
    FakeWebSocket.last.open();
    FakeWebSocket.last.receive(new Uint8Array([0, 0, 0, 3, 3, 123, 125]).buffer);
    expect(events).toEqual(['connect']);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toBeInstanceOf(Uint8Array);
    expect([...chunks[0]!]).toEqual([0, 0, 0, 3, 3, 123, 125]);
  });

  it('writes bytes once open and drops them before that', () => {
    const socket = connect()(1, 'h');
    socket.write(new Uint8Array([1]));
    FakeWebSocket.last.open();
    socket.write(new Uint8Array([2]));
    expect(FakeWebSocket.last.sent.map((b) => [...b])).toEqual([[2]]);
  });

  it('maps close and error, and is destroyed once the socket closes', () => {
    const socket = connect()(1, 'h');
    const events: string[] = [];
    socket.on('close', () => events.push('close'));
    socket.on('error', () => events.push('error'));
    expect(socket.destroyed).toBe(false);
    FakeWebSocket.last.fail();
    FakeWebSocket.last.hangUp();
    expect(events).toEqual(['error', 'close']);
    expect(socket.destroyed).toBe(true);
  });

  it('destroy closes the WebSocket and later writes are a no-op', () => {
    const socket = connect()(1, 'h');
    FakeWebSocket.last.open();
    socket.destroy();
    expect(FakeWebSocket.last.closed).toBe(true);
    expect(socket.destroyed).toBe(true);
    socket.write(new Uint8Array([3]));
    expect(FakeWebSocket.last.sent).toEqual([]);
  });
});
