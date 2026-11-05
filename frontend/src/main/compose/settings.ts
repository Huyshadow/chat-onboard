import { app, BrowserWindow, nativeTheme } from 'electron';
import { settingsGet, settingsUpdate } from '../../shared/ipc/channels/settings';
import { settingsChanged } from '../../shared/ipc/events';
import type { Logger } from '../../platform/logger';
import { makeSettingsHandlers } from '../adapters/ipc/handlers/settings';
import { createSettingsService } from '../adapters/settings/settings-service';
import { applyThemeSource, syncWindowBackgrounds } from '../adapters/shell/theme';
import type { Broadcast } from './ipc';

export async function composeSettings({ log, broadcast }: { log: Logger; broadcast: Broadcast }) {
  const service = await createSettingsService({
    dir: app.getPath('userData'),
    log,
    applyTheme: (theme) => applyThemeSource(nativeTheme, theme),
  });
  syncWindowBackgrounds(nativeTheme, () => BrowserWindow.getAllWindows());
  service.onChange((view) => broadcast(settingsChanged, view));
  const handlers = makeSettingsHandlers(service);
  return { service, handlers: { [settingsGet.name]: handlers.get, [settingsUpdate.name]: handlers.update } };
}
