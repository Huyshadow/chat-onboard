import type { Server } from 'node:net';

export async function listen(server: Server, port = 0): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      server.off('error', failed);
      server.off('listening', ready);
    };
    const failed = (error: Error) => {
      cleanup();
      reject(error);
    };
    const ready = () => {
      cleanup();
      resolve();
    };
    server.once('error', failed);
    server.once('listening', ready);
    try {
      server.listen(port, '127.0.0.1');
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
