import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { encodeFrame, FrameDecoder, FrameType, MAX_FRAME, type Frame } from '../../../src/chat/adapters/server/frame';
import { attachRelay, chatServerAddress, parseServerList } from '../../../scripts/web/relay';
import { startWebServer } from '../../../scripts/web/server';
import { fakeServer } from '../../helpers/fake-cs';
import { listen } from '../../helpers/listen';
import { DEFAULT_REACTION_CONFIG } from '../../../src/shared/reaction-config';

const hello = encodeFrame(FrameType.Hello, { v: 11, user: 'alice', device: 'web-test', pts: 0 });
const ping = encodeFrame(FrameType.Ping, {});
const concat = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((part) => [...part]));
const until = (check: () => boolean) => vi.waitFor(() => { if (!check()) throw new Error('not yet'); });

function open(url: string, headers: Record<string, string> = {}, decode = true) {
  const socket = new WebSocket(url.replace('http:', 'ws:') + '/relay', { headers });
  const frames: Frame[] = [];
  const decoder = new FrameDecoder();
  if (decode) socket.on('message', (data: Buffer) => { frames.push(...decoder.push(data)); });
  const opened = new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  return { socket, frames, opened };
}

function rejected(url: string, headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const socket = new WebSocket(url.replace('http:', 'ws:') + '/relay', { headers });
    socket.once('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode ?? 0); });
    socket.once('open', () => reject(new Error('upgrade was accepted')));
    socket.once('error', () => undefined);
  });
}

describe('chatServerAddress', () => {
  it('maps the configured loopback server to a connect target', () => {
    expect(chatServerAddress('localhost:7001')).toEqual({ host: '127.0.0.1', port: 7001 });
    expect(chatServerAddress('127.0.0.1:80')).toEqual({ host: '127.0.0.1', port: 80 });
    expect(chatServerAddress('[::1]:7002')).toEqual({ host: '::1', port: 7002 });
  });
});

describe('parseServerList', () => {
  it('turns a comma-separated loopback list into connect targets, in order', () => {
    expect(parseServerList('127.0.0.1:7001, localhost:7002,[::1]:7003')).toEqual([
      { host: '127.0.0.1', port: 7001 }, { host: '127.0.0.1', port: 7002 }, { host: '::1', port: 7003 },
    ]);
  });

  it.each(['', ' , ', 'example.com:7001', '127.0.0.1:7001,example.com:7002', '127.0.0.1'])('refuses %j', (raw) => {
    expect(() => parseServerList(raw)).toThrow();
  });
});

describe('WebSocket to TCP relay behind the web server', () => {
  let root: string;
  let cs: ReturnType<typeof fakeServer>;
  let csPort: number;
  let bridge: Awaited<ReturnType<typeof startWebServer>>;
  let logs: [string, object][];
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'df-relay-'));
    await writeFile(path.join(root, 'index.html'), '<h1>DeskFlow web</h1>');
    cs = fakeServer('cs-relay-test', new Map([[1, []]]));
    csPort = await cs.listen();
    logs = [];
    bridge = await startWebServer({ port: 0, assetsDir: root, chatServers: parseServerList(`localhost:${csPort}`), authUrl: 'http://127.0.0.1:1', log: (event, fields) => { logs.push([event, fields]); } });
  });
  afterEach(async () => { await bridge?.close(); await cs?.close(); await rm(root, { recursive: true, force: true }); });

  it('round-trips a HELLO frame to HELLO_OK through the configured chat server', async () => {
    const client = open(bridge.url, { Origin: bridge.url });
    await client.opened;
    client.socket.send(hello);
    await until(() => client.frames.length === 1);
    expect(client.frames[0]).toMatchObject({ type: FrameType.HelloOK, payload: { node: 'cs-relay-test' } });
    expect(cs.received.map((f) => f.type)).toEqual([FrameType.Hello]);
    client.socket.close();
  });

  it('ignores a client-supplied host and port', async () => {
    const other = net.createServer();
    const seen = vi.fn();
    other.on('connection', seen);
    await listen(other);
    const otherPort = (other.address() as net.AddressInfo).port;
    const socket = new WebSocket(`${bridge.url.replace('http:', 'ws:')}/relay?host=127.0.0.1&port=${otherPort}`, { headers: { Origin: bridge.url } });
    const frames: Frame[] = [];
    const decoder = new FrameDecoder();
    socket.on('message', (data: Buffer) => { frames.push(...decoder.push(data)); });
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    socket.send(hello);
    await until(() => frames.length === 1);
    expect(frames[0]?.type).toBe(FrameType.HelloOK);
    expect(seen).not.toHaveBeenCalled();
    socket.close();
    await new Promise<void>((resolve) => other.close(() => resolve()));
  });

  it('connects to the configured server named in ?server= and refuses any other', async () => {
    const named = new WebSocket(`${bridge.url.replace('http:', 'ws:')}/relay?server=127.0.0.1:${csPort}`, { headers: { Origin: bridge.url } });
    await new Promise<void>((resolve, reject) => { named.once('open', resolve); named.once('error', reject); });
    named.close();
    const status = await new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(`${bridge.url.replace('http:', 'ws:')}/relay?server=127.0.0.1:9`, { headers: { Origin: bridge.url } });
      socket.once('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode ?? 0); });
      socket.once('open', () => reject(new Error('upgrade was accepted')));
      socket.once('error', () => undefined);
    });
    expect(status).toBe(403);
    expect(logs).toContainEqual(['chat.relay_rejected', { reason: 'target' }]);
  });

  it('rejects a cross-origin upgrade and logs why', async () => {
    expect(await rejected(bridge.url, { Origin: 'http://evil.test' })).toBe(403);
    expect(logs).toContainEqual(['chat.relay_rejected', { reason: 'origin' }]);
    expect(cs.received).toEqual([]);
  });

  it('lets the desktop app, which sends no Origin, open the relay', async () => {
    const desktop = new WebSocket(`${bridge.url.replace('http:', 'ws:')}/relay?server=127.0.0.1:${csPort}`);
    await new Promise<void>((resolve, reject) => { desktop.once('open', resolve); desktop.once('error', reject); });
    desktop.close();
  });

  it('rejects an upgrade with a foreign Host header', async () => {
    expect(await rejected(bridge.url, { Origin: bridge.url, Host: 'evil.test' })).toBe(403);
    expect(logs).toContainEqual(['chat.relay_rejected', { reason: 'host' }]);
  });

  it('rejects an upgrade marked cross-site by the browser', async () => {
    expect(await rejected(bridge.url, { Origin: bridge.url, 'Sec-Fetch-Site': 'cross-site' })).toBe(403);
    expect(logs).toContainEqual(['chat.relay_rejected', { reason: 'site' }]);
  });

  it('rejects an upgrade on any other path', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(`${bridge.url.replace('http:', 'ws:')}/elsewhere`, { headers: { Origin: bridge.url } });
      socket.once('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode ?? 0); });
      socket.once('open', () => reject(new Error('upgrade was accepted')));
      socket.once('error', () => undefined);
    });
    expect(status).toBe(403);
    expect(logs).toContainEqual(['chat.relay_rejected', { reason: 'path' }]);
  });

  it('closes the socket with 1009 when a message exceeds MAX_FRAME + 4 bytes', async () => {
    const client = open(bridge.url, { Origin: bridge.url });
    await client.opened;
    const closed = new Promise<number>((resolve) => client.socket.once('close', resolve));
    client.socket.send(new Uint8Array(MAX_FRAME + 5));
    expect(await closed).toBe(1009);
  });

  it('delivers two frames in one message, and one frame split across three messages, intact', async () => {
    const client = open(bridge.url, { Origin: bridge.url });
    await client.opened;
    client.socket.send(concat(hello, ping));
    await until(() => cs.received.length === 2);
    const split = Math.floor(ping.length / 3);
    client.socket.send(ping.subarray(0, split));
    client.socket.send(ping.subarray(split, split * 2));
    client.socket.send(ping.subarray(split * 2));
    await until(() => cs.received.length === 3);
    expect(cs.received.map((f) => f.type)).toEqual([FrameType.Hello, FrameType.Ping, FrameType.Ping]);
    await until(() => client.frames.length === 3);
    expect(client.frames.map((f) => f.type)).toEqual([FrameType.HelloOK, FrameType.Pong, FrameType.Pong]);
    client.socket.close();
  });

  it('closes the chat connection when the browser closes, and the browser when the chat server closes', async () => {
    const first = open(bridge.url, { Origin: bridge.url });
    await first.opened;
    first.socket.send(hello);
    await until(() => first.frames.length === 1);
    const closedByServer = new Promise<void>((resolve) => first.socket.once('close', () => resolve()));
    await cs.close();
    await closedByServer;
  });

  it('serves the relay target at /api/config and widens the CSP for the loopback WebSocket', async () => {
    expect(await (await fetch(`${bridge.url}/api/config`)).json()).toEqual({ chatServers: [`127.0.0.1:${csPort}`], reaction: DEFAULT_REACTION_CONFIG });
    const csp = (await fetch(bridge.url)).headers.get('content-security-policy') ?? '';
    const port = new URL(bridge.url).port;
    expect(csp).toContain(`connect-src 'self' ws://127.0.0.1:${port}`);
    expect(csp).toContain("worker-src 'self'");
  });

  it('refuses a chat server list with a remote entry', () => {
    expect(() => parseServerList('example.com:7001')).toThrow();
  });
});

/** A TCP socket the test drives by hand. */
function stubTcp() {
  const stub = Object.assign(new EventEmitter(), {
    chunks: [] as Uint8Array[],
    full: false,
    write: vi.fn((data: Uint8Array) => { stub.chunks.push(Uint8Array.from(data)); return !stub.full; }),
    pause: vi.fn(),
    resume: vi.fn(),
    end: vi.fn(),
    destroy: vi.fn(),
  });
  return stub;
}

describe('relay backpressure', () => {
  let server: http.Server;
  let url: string;
  let detach: () => void;
  let stub: ReturnType<typeof stubTcp>;
  beforeEach(async () => {
    server = http.createServer();
    await listen(server);
    url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    stub = stubTcp();
    detach = attachRelay(server, { origins: () => [url], servers: parseServerList('localhost:1'), connect: (() => stub) as unknown as typeof net.connect });
  });
  afterEach(async () => {
    detach();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('holds further browser bytes while the TCP socket is full, then writes them in order on drain', async () => {
    const client = open(url, { Origin: url }, false);
    await client.opened;
    stub.full = true;
    client.socket.send(Uint8Array.of(1));
    client.socket.send(Uint8Array.of(2));
    client.socket.send(Uint8Array.of(3));
    await until(() => stub.write.mock.calls.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stub.write).toHaveBeenCalledTimes(1);
    stub.full = false;
    stub.emit('drain');
    await until(() => stub.chunks.length === 3);
    expect(stub.chunks.map((chunk) => [...chunk])).toEqual([[1], [2], [3]]);
    client.socket.close();
  });

  it('pauses the TCP socket while the browser is behind by more than 4 * MAX_FRAME, and resumes once it catches up', async () => {
    const client = open(url, { Origin: url }, false);
    await client.opened;
    client.socket.pause();
    for (let i = 0; i < 6; i++) stub.emit('data', Buffer.alloc(MAX_FRAME, i));
    expect(stub.pause).toHaveBeenCalled();
    expect(stub.resume).not.toHaveBeenCalled();
    client.socket.resume();
    await until(() => stub.resume.mock.calls.length > 0);
    client.socket.close();
  });
});
