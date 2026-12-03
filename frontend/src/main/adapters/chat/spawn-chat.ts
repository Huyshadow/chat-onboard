import type { Logger } from '@platform/logger';
import { stripObserveEnv } from '@shared/observe/event';
import { spawnUtility } from '../workers/spawn-utility';
import type { ChatLink } from './chat-host';

export const CHAT_SERVICE_NAME = 'DeskFlow Chat';

/** A packaged build forks the chat process without the observe variables, so CHAT_OBSERVE in a user's shell cannot start the harness there. */
export function spawnChatWorker(modulePath: string, log: Logger, packaged = false): ChatLink {
  return spawnUtility({ modulePath, serviceName: CHAT_SERVICE_NAME, maxOldSpaceMb: 256, log, logPrefix: 'chat', ...(packaged && { env: stripObserveEnv(process.env) }) });
}
