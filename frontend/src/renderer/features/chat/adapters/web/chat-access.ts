import type { BrowserChatAccess } from '@renderer/features/chat/application/chat-access';
import type { WebChatApi } from './api';

/** Composition root for the browser page: the HTTP bridge is the only capability it owns. */
export function createBrowserChatAccess(api: WebChatApi): BrowserChatAccess {
  return {
    kind: 'browser',
    snapshot: (convId) => api.snapshot(convId),
    action: (action, convId) => api.action(action, convId),
    newId: () => api.newId(),
    send: (action, convId) => api.send(action, convId),
    loaded: () => api.loaded(),
    ...(api.markRead && { markRead: (convId) => api.markRead!(convId) }),
    ...(api.onProgress && { onProgress: (cb) => api.onProgress!(cb) }),
  };
}
