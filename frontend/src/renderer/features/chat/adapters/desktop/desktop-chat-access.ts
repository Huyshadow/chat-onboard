import type { DesktopApi } from '@shared/desktop-api';
import type { DesktopChatAccess } from '@renderer/features/chat/application/chat-access';
import type { DirectoryPort } from '@renderer/features/chat/application/directory-port';
import { openChatCache } from '../cache/cache-db';
import { createChatSearch } from '../search/search-client';
import { withOfflineTitles, type TitleCache } from '@renderer/features/chat/application/offline-directory';
import { createDesktopDirectory } from './desktop-directory';

/** Desktop access for the renderer: the application ports plus the operations the panel calls directly. */
export interface DesktopRendererAccess extends DesktopChatAccess {
  chat: DesktopApi['chat'];
  settings: DesktopApi['settings'];
  directory: DirectoryPort;
  search: { create(): ReturnType<typeof createChatSearch> };
}

/** The offline chat list on the desktop: the titles live in the SQLite `conversations` table, over the window DAL port. */
function desktopTitleCache(chat: Pick<DesktopApi['chat'], 'keptTitles' | 'keepTitles'>): TitleCache {
  return {
    save: (items) => void chat.keepTitles({ items }).catch(() => undefined),
    load: async () => {
      const res = await chat.keptTitles().catch(() => null);
      return res?.ok ? res.data.items : [];
    },
  };
}

/** Composition root for the Electron renderer: binds the preload API, IndexedDB cache and search worker. */
export function createDesktopChatAccess(api: DesktopApi): DesktopRendererAccess {
  return {
    kind: 'desktop',
    chat: api.chat,
    settings: api.settings,
    directory: withOfflineTitles(createDesktopDirectory(api.chat), desktopTitleCache(api.chat)),
    history: {
      messages: (query) => api.chat.messages(query),
      onChanged: (listener) => api.chat.onChanged(listener),
      fromServer: (query) => api.chat.history(query),
    },
    read: { markRead: (convId) => api.chat.markRead(convId), receipts: (convId) => api.chat.receipts(convId) },
    cache: { open: () => openChatCache() },
    search: { create: () => createChatSearch() },
  };
}
