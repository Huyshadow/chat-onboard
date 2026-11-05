import type { settingsGet, settingsUpdate } from '../../../../shared/ipc/channels/settings';
import type { SettingsService } from '../../../settings/settings-service';
import type { Handler } from '../../../../platform/router';

export interface SettingsHandlers {
  get: Handler<typeof settingsGet>;
  update: Handler<typeof settingsUpdate>;
}

export function makeSettingsHandlers(service: Pick<SettingsService, 'view' | 'update'>): SettingsHandlers {
  return {
    get: async () => service.view(),
    update: (patch) => service.update(patch),
  };
}
