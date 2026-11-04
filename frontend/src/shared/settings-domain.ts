import type { ChatTarget } from './chat-session-domain';

export type ThemeName = 'system' | 'light' | 'dark';

export interface SettingsValue {
  appearance: { theme: ThemeName };
  chat: ChatTarget | null;
}

export interface SettingsPatchValue {
  appearance?: { theme?: ThemeName };
}

export interface SettingsViewValue {
  settings: SettingsValue;
  readOnly: boolean;
  revision: number;
}

/** The change is in effect for this run but could not be written; a read-only session never raises it. */
export class SettingsNotSavedError extends Error {
  override name = 'SettingsNotSavedError';
  constructor() {
    super('settings not saved');
  }
}
