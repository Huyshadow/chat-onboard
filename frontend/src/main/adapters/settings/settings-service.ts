import {
  DEFAULT_SETTINGS,
  Settings,
  type ChatSettings,
  type SettingsPatch,
  type SettingsView,
  type ThemeSource,
} from '../../../shared/ipc/channels/settings';
import { IpcError } from '../../../shared/ipc/errors';
import type { Logger } from '../../../platform/logger';
import { createVersionedFile, type VersionedFileFs } from '../../../platform/versioned-file';
import { SETTINGS_MIGRATIONS } from './migrations';
import { createEmitter } from '../../../platform/emitter';
import { createSettingsApplication } from '../../application/settings';
import { SettingsNotSavedError } from '../../../shared/domain/settings-domain';

export const SETTINGS_FILE = 'settings.json';
export const SETTINGS_VERSION = 6;

export interface SettingsService {
  view(): SettingsView;
  update(patch: SettingsPatch): Promise<SettingsView>;
  /** Main-only: the renderer reaches this through chat:configure, which validates and mints the device id. */
  setChat(chat: ChatSettings | null): Promise<SettingsView>;
  onChange(listener: (view: SettingsView) => void): () => void;
}

export interface SettingsServiceOptions {
  dir: string;
  log: Logger;
  applyTheme(theme: ThemeSource): void;
  fs?: VersionedFileFs;
  now?: () => number;
}

export async function createSettingsService(opts: SettingsServiceOptions): Promise<SettingsService> {
  const { log } = opts;
  const file = createVersionedFile<Settings>({
    dir: opts.dir,
    fileName: SETTINGS_FILE,
    version: SETTINGS_VERSION,
    schema: Settings,
    migrations: SETTINGS_MIGRATIONS,
    logPrefix: 'settings',
    log,
    fs: opts.fs,
    now: opts.now,
  });
  const loaded = await file.load();
  const readOnly = loaded.status === 'readOnly';
  const changes = createEmitter<SettingsView>((err) => log.error('settings.listener_failed', { err }));
  const app = createSettingsApplication({
    initial: loaded.status === 'ok' ? loaded.value : DEFAULT_SETTINGS,
    readOnly,
    normalize: (candidate) => Settings.parse(candidate),
    save: (value) => file.save(value),
    applyTheme: opts.applyTheme,
    publish: changes.emit,
    log,
  });

  // The application reports a failed write in plain terms; the page is told through the channel's error.
  async function notSaved<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (err) {
      if (err instanceof SettingsNotSavedError) throw new IpcError('E_NOT_SAVED', 'The change applies until you quit but could not be saved', true);
      throw err;
    }
  }

  return {
    view: app.view,
    update: (patch) => notSaved(app.update(patch)),
    setChat: (chat) => notSaved(app.setChat(chat)),
    onChange: changes.on,
  };
}
