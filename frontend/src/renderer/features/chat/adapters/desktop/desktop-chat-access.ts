import type { DesktopApi } from '@shared/desktop-api';
import type { DesktopChatAccess } from '@renderer/features/chat/application/chat-access';
import { openChatCache } from '../cache/cache-db';
import { createChatSearch } from '../search/search-client';

/** Desktop access for the renderer: the application ports plus the operations the panel calls directly. */
export interface DesktopRendererAccess extends DesktopChatAccess {
  chat: DesktopApi['chat'];
  settings: DesktopApi['settings'];
  search: { create(): ReturnType<typeof createChatSearch> };
}

/** Composition root for the Electron renderer: binds the preload API, IndexedDB cache and search worker. */
export function createDesktopChatAccess(api: DesktopApi): DesktopRendererAccess {
  return {
    kind: 'desktop',
    chat: api.chat,
    settings: api.settings,
    history: {
      messages: (query) => api.chat.messages(query),
      onChanged: (listener) => api.chat.onChanged(listener),
    },
    read: { markRead: (convId) => api.chat.markRead(convId) },
    cache: { open: () => openChatCache() },
    search: { create: () => createChatSearch() },
  };
}
