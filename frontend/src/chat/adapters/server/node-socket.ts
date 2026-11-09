import net from 'node:net';
import type { ByteSocket } from './socket';

export function nodeConnect(port: number, host: string): ByteSocket {
  const socket = net.connect({ port, host });
  socket.setNoDelay(true);
  return socket;
}
