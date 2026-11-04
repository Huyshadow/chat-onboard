import {
  DEFAULT_SETTINGS,
  Settings,
  type ChatSettings,
  type SettingsPatch,
  type SettingsView,
  type ThemeSource,
} from '../../shared/ipc/channels/settings';
import { IpcError } from '../../shared/ipc/errors';
import type { Logger } from '../../platform/logger';
import { createVersionedFile, type VersionedFileFs } from '../../platform/versioned-file';
import { SETTINGS_MIGRATIONS } from './migrations';
import { createEmitter } from '../../platform/emitter';

export const SETTINGS_FILE = 'settings.json';
export const SETTINGS_VERSION = 5;

export interface SettingsService {
  view(): SettingsView;
  update(patch: SettingsPatch): Promise<SettingsView>;
  /** Main-only: the renderer reaches this through chat:configure, which validates and mints the device id. */
  setChat(chat: ChatSettings | null): Promise<SettingsView>;
  /** Main-only and durable: a failed write leaves suppression unchanged. */
  suppressLegacyDraftImport(identity: string): Promise<SettingsView>;
  onChange(listener: (view: SettingsView) => void): () => void;
}

export interface SettingsServiceOptions {
  dir: string;
  log: Logger;
  applyTheme(theme: ThemeSource): void;
  fs?: VersionedFileFs;
  now?: () => number;
}

// Each section in a patch is merged into its current section; SettingsPatch decides which sections a page may touch.
function merge(current: Settings, patch: SettingsPatch): Settings {
  const next: Record<string, unknown> = { ...current };
  for (const [section, values] of Object.entries(patch)) next[section] = { ...(current[section as keyof Settings] ?? {}), ...values };
  return Settings.parse(next);
}

function changedSections(before: Settings, after: Settings): string[] {
  return (Object.keys(after) as (keyof Settings)[]).filter(
    (key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]),
  );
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
  let settings: Settings = loaded.status === 'ok' ? loaded.value : DEFAULT_SETTINGS;
  const readOnly = loaded.status === 'readOnly';
  let revision = 0;
  const changes = createEmitter<SettingsView>((err) => log.error('settings.listener_failed', { err }));
  opts.applyTheme(settings.appearance.theme);

  const view = (): SettingsView => ({ settings, readOnly, revision });

  async function commit(next: Settings): Promise<SettingsView> {
    const sections = changedSections(settings, next);
    if (sections.length === 0) return view();
    settings = next;
    revision += 1;
    opts.applyTheme(settings.appearance.theme);
    log.info('settings.updated', { sections, persisted: !readOnly });
    const current = view();
    changes.emit(current);
    const persisted = await file.save(settings);
    // A read-only session is a state the view already carries; a failed write is news to the caller.
    if (!persisted && !readOnly) {
      throw new IpcError('E_NOT_SAVED', 'The change applies until you quit but could not be saved', true);
    }
    return current;
  }

  let tail: Promise<unknown> = Promise.resolve();
  function serial(work: () => Promise<SettingsView>): Promise<SettingsView> {
    const run = tail.then(work);
    tail = run.catch(() => undefined);
    return run;
  }

  return {
    view,

    update: (patch) => serial(() => commit(merge(settings, patch))),

    setChat: (chat) => serial(() => commit(Settings.parse({ ...settings, chat }))),

    suppressLegacyDraftImport: (identity) => serial(async () => {
      if (readOnly) throw new IpcError('E_NOT_SAVED', 'Draft migration preferences could not be saved', true);
      const keys = [...new Set([...settings.legacyDraftSuppressed, identity])];
      const next = Settings.parse({ ...settings, legacyDraftSuppressed: keys });
      if (JSON.stringify(settings.legacyDraftSuppressed) === JSON.stringify(keys)) return view();
      if (!(await file.save(next))) throw new IpcError('E_NOT_SAVED', 'Draft migration preferences could not be saved', true);
      settings = next;
      revision += 1;
      log.info('settings.updated', { sections: ['legacyDraftSuppressed'], persisted: true });
      changes.emit(view());
      return view();
    }),

    onChange: changes.on,
  };
}
