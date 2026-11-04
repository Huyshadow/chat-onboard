import { z } from 'zod';
import { CHANNELS } from '../channel-names';
import { defineChannel } from '../contract';
import { ChatServer } from './chat';
import { ChatName } from '../primitives';

export const ThemeSource = z.enum(['system', 'light', 'dark']);
export type ThemeSource = z.infer<typeof ThemeSource>;

export const ChatSettings = z
  .object({
    user: ChatName,
    server: ChatServer,
    device: ChatName,
    migrateFullyDone: z.boolean().optional(),
  })
  .strict();
export type ChatSettings = z.infer<typeof ChatSettings>;

export const Settings = z
  .object({
    appearance: z.object({ theme: ThemeSource }).strict(),
    chat: ChatSettings.nullable(),
    legacyDraftSuppressed: z.array(z.string().min(1).max(129)).default([]),
  })
  .strict();
export type Settings = z.infer<typeof Settings>;

export const DEFAULT_SETTINGS: Settings = Object.freeze({ appearance: Object.freeze({ theme: 'system' }), chat: null, legacyDraftSuppressed: [] });

const nonEmpty = (value: object) => Object.keys(value).length > 0;

export const SettingsPatch = z
  .object({
    appearance: z.object({ theme: ThemeSource.optional() }).strict().refine(nonEmpty, 'empty section').optional(),
  })
  .strict()
  .refine(nonEmpty, 'empty patch');
export type SettingsPatch = z.infer<typeof SettingsPatch>;

export const SettingsView = z
  .object({ settings: Settings, readOnly: z.boolean(), revision: z.number().int().nonnegative() })
  .strict();
export type SettingsView = z.infer<typeof SettingsView>;

export const settingsGet = defineChannel({
  name: CHANNELS.settingsGet,
  request: z.undefined(),
  response: SettingsView,
  errors: [],
  timeoutMs: 5_000,
  log: [],
});

export const settingsUpdate = defineChannel({
  name: CHANNELS.settingsUpdate,
  request: SettingsPatch,
  response: SettingsView,
  errors: ['E_NOT_SAVED'],
  timeoutMs: 5_000,
  log: [],
});
