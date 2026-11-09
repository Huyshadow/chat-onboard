import net from 'node:net';

/** The slice of a byte-stream socket the chat client uses; Node's `net.Socket` and a browser WebSocket both fit. */
export interface ByteSocket {
  write(bytes: Uint8Array): void;
  destroy(): void;
  readonly destroyed: boolean;
  on(event: 'connect' | 'close', cb: () => void): void;
  on(event: 'data', cb: (bytes: Uint8Array) => void): void;
  on(event: 'error', cb: (err: unknown) => void): void;
}

export type Connect = (port: number, host: string) => ByteSocket;

export function nodeConnect(port: number, host: string): ByteSocket {
  const socket = net.connect({ port, host });
  socket.setNoDelay(true);
  return socket;
}
