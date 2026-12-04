import { MessageChannelMain, utilityProcess, type MessagePortMain } from 'electron';
import type { Logger } from '@platform/logger';

export interface UtilityLink<T> {
  /** transfer: MessagePorts that travel with the message. */
  post(message: T, transfer?: unknown[]): void;
  onMessage(listener: (raw: unknown) => void): void;
  onExit(listener: (code: number) => void): void;
  kill(): void;
}

/**
 * Forks a worker with a heap cap and hands it one MessagePort; everything after the first message rides
 * the port. A pathological input should OOM the worker, which its supervisor survives, not the machine.
 */
export function spawnUtility<T>(opts: { modulePath: string; serviceName: string; maxOldSpaceMb: number; log: Logger; logPrefix: string; /** The child's environment; default: this process's. */ env?: Record<string, string | undefined> }): UtilityLink<T> {
  const child = utilityProcess.fork(opts.modulePath, [], {
    serviceName: opts.serviceName,
    execArgv: [`--max-old-space-size=${opts.maxOldSpaceMb}`],
    stdio: 'inherit',
    ...(opts.env && { env: opts.env as NodeJS.ProcessEnv }),
  });
  // Electron documents a FatalError 'error' event, and an 'error' emitted with no listener throws in main.
  // (Measured on 44.4.5/macOS: a heap-cap OOM arrives only as exit code 5, which the supervisor handles.)
  child.on('error', (type, location) => opts.log.error(`${opts.logPrefix}.fatal`, { type, location }));
  const { port1, port2 } = new MessageChannelMain();
  child.postMessage({ type: 'port' }, [port2]);
  port1.start();
  return {
    post: (message, transfer = []) => port1.postMessage(message, transfer as MessagePortMain[]),
    onMessage: (listener) => port1.on('message', (event) => listener(event.data)),
    onExit: (listener) =>
      child.once('exit', (code) => {
        port1.close();
        listener(code);
      }),
    kill: () => {
      child.kill();
    },
  };
}
