import { createPortRouter, type ServedPort } from '../platform/port-router';
import type { Logger } from '../platform/logger';
import { PORT_CHANNELS, type PortChannel } from '../shared/ipc/chat-port';
import type { RequestOut } from '../shared/ipc/contract';
import { IpcError } from '../shared/ipc/errors';
import { opFor } from './port-ops';
import type { ChatOp } from './port-protocol';

/** A renderer's end of a channel main brokered, as the chat process sees it. */
export type RendererPort = ServedPort;

export interface PortServerDeps {
  log: Logger;
  /** Runs work on the chat process's one serial chain, behind start/stop and main's own requests. */
  enqueue<T>(work: () => Promise<T>): Promise<T>;
  /** Answers an op for the current session; null when chat is not configured. */
  answer(op: ChatOp): Promise<unknown> | null;
  timeoutSignal?(ms: number): AbortSignal;
}

export interface PortServer {
  attach(port: RendererPort, portId: string, windowId: number): void;
}

export function createPortServer(deps: PortServerDeps): PortServer {
  return createPortRouter({
    log: deps.log,
    channels: PORT_CHANNELS,
    enqueue: deps.enqueue,
    busy: { code: 'E_CHAT_UNAVAILABLE', message: 'Chat is not responding' },
    ...(deps.timeoutSignal && { timeoutSignal: deps.timeoutSignal }),
    handle: async (channel, req) => {
      const answered = deps.answer(opFor(channel as PortChannel, req as RequestOut<PortChannel>));
      if (!answered) throw new IpcError('E_CHAT_NOT_CONFIGURED', 'Chat is not set up');
      return answered;
    },
  });
}
