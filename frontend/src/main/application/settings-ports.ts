import type { SettingsPatchValue, SettingsValue, SettingsViewValue, ThemeName } from '../../shared/domain/settings-domain';
import type { ChatTarget } from '../../shared/domain/chat-session-domain';

export interface SettingsDeps {
  initial: SettingsValue;
  readOnly: boolean;
  /** Validates a candidate (schema parsing lives in the adapter) and returns the accepted value or throws. */
  normalize(candidate: unknown): SettingsValue;
  /** false when the write failed. */
  save(value: SettingsValue): Promise<boolean>;
  applyTheme(theme: ThemeName): void;
  publish(view: SettingsViewValue): void;
  log: { info(event: string, fields?: Record<string, unknown>): void };
}

export interface SettingsApplication {
  view(): SettingsViewValue;
  /** Rejects with SettingsNotSavedError after the change took effect, when the write failed. */
  update(patch: SettingsPatchValue): Promise<SettingsViewValue>;
  setChat(chat: ChatTarget | null): Promise<SettingsViewValue>;
}
