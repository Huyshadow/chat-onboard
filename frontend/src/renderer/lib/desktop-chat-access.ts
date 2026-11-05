import type { DesktopApi } from '../../shared/desktop-api';
import type { DesktopChatAccess } from '../features/chat/application/chat-access';
import { openChatCache } from '../features/chat/adapters/cache/cache-db';
import { createChatSearch } from '../features/chat/adapters/search/search-client';

/** Desktop access for the renderer: the application ports plus the operations the panel calls directly. */
export interface DesktopRendererAccess extends DesktopChatAccess {
  chat: DesktopApi['chat'];
  search: { create(): ReturnType<typeof createChatSearch> };
}

/** Composition root for the Electron renderer: binds the preload API, IndexedDB cache and search worker. */
export function createDesktopChatAccess(api: DesktopApi): DesktopRendererAccess {
  return {
    kind: 'desktop',
    chat: api.chat,
    history: {
      messages: (query) => api.chat.messages(query),
      onChanged: (listener) => api.chat.onChanged(listener),
    },
    read: { markRead: (convId) => api.chat.markRead(convId) },
    cache: { open: () => openChatCache() },
    search: { create: () => createChatSearch() },
  };
}
