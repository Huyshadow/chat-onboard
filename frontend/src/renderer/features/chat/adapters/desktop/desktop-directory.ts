import type { DesktopApi } from '@shared/desktop-api';
import type { DirectoryPort } from '@renderer/features/chat/application/directory/directory-port';

/** The desktop's directory: the three account-service channels the preload already exposes. */
export function createDesktopDirectory(chat: Pick<DesktopApi['chat'], 'conversationTitles' | 'searchUsers' | 'createConversation' | 'presence'>): DirectoryPort {
  return {
    conversations: () => chat.conversationTitles(),
    searchUsers: (req) => chat.searchUsers(req),
    createConversation: (req) => chat.createConversation(req),
    presence: (req) => chat.presence(req),
  };
}
