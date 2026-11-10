import { ThemeSource } from '@shared/ipc/channels/settings';
import type { Migrations } from '@platform/versioned-file';

// Each step is frozen once released: a later schema change adds a step, it never edits an old one,
// because an old step's input is a file that already exists on someone's disk.
export const SETTINGS_MIGRATIONS: Migrations = {
  1: (data) => {
    const theme = ThemeSource.safeParse((data as { theme?: unknown }).theme);
    return { appearance: { theme: theme.success ? theme.data : 'system' } };
  },
  2: (data) => ({ ...(data as object), chat: null }),
  3: (data) => data,
  4: (data) => ({ ...(data as object), legacyDraftSuppressed: [] }),
  5: (data) => {
    const previous = data as { appearance: unknown; chat: { user: unknown; server: unknown; device: unknown } | null };
    const chat = previous.chat;
    return { appearance: previous.appearance, chat: chat === null ? null : { user: chat.user, server: chat.server, device: chat.device } };
  },
  // The chat servers belong to the app (CHAT_SERVER), not to the user's profile.
  6: (data) => {
    const previous = data as { appearance: unknown; chat: { user: unknown; device: unknown } | null };
    const chat = previous.chat;
    return { appearance: previous.appearance, chat: chat === null ? null : { user: chat.user, device: chat.device } };
  },
};
