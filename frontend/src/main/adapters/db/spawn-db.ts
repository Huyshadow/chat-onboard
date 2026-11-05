import type { Logger } from '../../../platform/logger';
import { spawnUtility } from '../../workers/spawn-utility';
import type { DbLink } from './db-host';

export const DB_SERVICE_NAME = 'DeskFlow DB';

export function spawnDbWorker(modulePath: string, log: Logger): DbLink {
  return spawnUtility({ modulePath, serviceName: DB_SERVICE_NAME, maxOldSpaceMb: 256, log, logPrefix: 'db' });
}
