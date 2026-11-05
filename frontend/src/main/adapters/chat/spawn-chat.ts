import type { Logger } from '../../../platform/logger';
import { spawnUtility } from '../../workers/spawn-utility';
import type { ChatLink } from './chat-host';

export const CHAT_SERVICE_NAME = 'DeskFlow Chat';

export function spawnChatWorker(modulePath: string, log: Logger): ChatLink {
  return spawnUtility({ modulePath, serviceName: CHAT_SERVICE_NAME, maxOldSpaceMb: 256, log, logPrefix: 'chat' });
}
