import type { BrowserChatAccess } from '@renderer/features/chat/application/chat-access';
import type { WebChatApi } from './api';

/** Composition root for the browser page: the HTTP bridge is the only capability it owns. */
export function createBrowserChatAccess(api: WebChatApi): BrowserChatAccess {
  return {
    kind: 'browser',
    snapshot: (convId) => api.snapshot(convId),
    action: (action, convId) => api.action(action, convId),
    loaded: () => api.loaded(),
    ...(api.markRead && { markRead: (convId) => api.markRead!(convId) }),
    ...(api.front && { front: () => api.front!() }),
    ...(api.older && { older: (convId, beforeSeq) => api.older!(convId, beforeSeq) }),
    ...(api.onProgress && { onProgress: (cb) => api.onProgress!(cb) }),
    ...(api.onEngine && { onEngine: (cb) => api.onEngine!(cb) }),
  };
}
