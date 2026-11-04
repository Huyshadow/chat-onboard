import net from 'node:net';
import { vi } from 'vitest';

export function createTestNet() {
  if (process.env.DESKFLOW_TEST_TRANSPORT === 'tcp') {
    return {
      createServer: (handler?: (socket: net.Socket) => void) => net.createServer(handler),
      connect: (port: number, host: string) => net.connect({ port, host }),
    };
  }

  const servers = new Map<number, net.Server>();
  let nextPort = 10_000;

  return {
    createServer(handler?: (socket: net.Socket) => void) {
      const server = net.createServer(handler);
      let port: number | null = null;
      vi.spyOn(server, 'listen').mockImplementation((...args: unknown[]) => {
        const requested = typeof args[0] === 'number' && args[0] !== 0 ? args[0] : nextPort++;
        if (servers.has(requested)) {
          queueMicrotask(() => server.emit('error', Object.assign(new Error('address in use'), { code: 'EADDRINUSE' })));
        } else {
          port = requested;
          servers.set(port, server);
          queueMicrotask(() => server.emit('listening'));
        }
        return server;
      });
      vi.spyOn(server, 'address').mockImplementation(() => port === null ? null : { address: '127.0.0.1', family: 'IPv4', port });
      vi.spyOn(server, 'close').mockImplementation((callback?: (error?: Error) => void) => {
        if (port !== null) servers.delete(port);
        port = null;
        queueMicrotask(() => { server.emit('close'); callback?.(); });
        return server;
      });
      return server;
    },
    connect(port: number, _host: string) {
      const client = new net.Socket();
      const server = servers.get(port);
      if (!server) {
        queueMicrotask(() => client.destroy(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })));
        return client;
      }
      const peer = new net.Socket();
      for (const [from, to] of [[client, peer], [peer, client]] as const) {
        vi.spyOn(from, 'write').mockImplementation((chunk: string | Uint8Array) => {
          const bytes = Buffer.from(chunk);
          queueMicrotask(() => { if (!to.destroyed) to.emit('data', bytes); });
          return !from.destroyed;
        });
        from.once('close', () => to.destroy());
      }
      queueMicrotask(() => {
        if (client.destroyed) return;
        server.emit('connection', peer);
        client.emit('connect');
      });
      return client;
    },
  };
}
