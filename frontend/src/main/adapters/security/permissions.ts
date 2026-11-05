import type { Session } from 'electron';
import type { Logger } from '../../../platform/logger';

export function applyPermissionPolicy(ses: Session, log: Logger): void {
  ses.setPermissionRequestHandler((_webContents, permission, callback) => {
    log.warn('security.permission_denied', { permission });
    callback(false);
  });
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
}
