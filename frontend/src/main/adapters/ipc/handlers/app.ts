import type { AppInfo, appGetInfo } from '../../../../shared/ipc/channels/app';
import type { Handler } from '../../../../platform/router';

export function makeAppGetInfoHandler(info: AppInfo): Handler<typeof appGetInfo> {
  return async () => info;
}
