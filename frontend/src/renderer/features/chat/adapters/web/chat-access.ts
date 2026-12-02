import type { BrowserChatAccess } from '@renderer/features/chat/application/chat-access';
import { createPageReacts, type PageReacts } from '@renderer/features/chat/application/page-reacts';
import { createReactNotify, type NotificationApi } from '../notify/web-notify';
import type { WebChatApi } from './api';

/** The page's localStorage, or null when the browser blocks it (pending_reacts then lives in memory). */
function pageStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Composition root for the browser page: the HTTP bridge is the only capability it owns. */
export function createBrowserChatAccess(api: WebChatApi): BrowserChatAccess {
  // v1/4: the page owns the reaction lane and pending_reacts (§8.5); the Worker relays its REACT batches and says what came back.
  // The notification's tap reaches the lane being created here (it runs later, never during the call).
  const reacts: PageReacts = createPageReacts({
    storage: pageStorage(),
    // C3 (spec 6.6, §8.7): the window's own Notification, only when the platform already granted it. A tap shows that chat.
    notify: createReactNotify({
      Notification: typeof Notification === 'undefined' ? undefined : (Notification as unknown as NotificationApi),
      focus: () => window.focus(),
      open: (convId, serverId) => reacts.attention.tapNotification(convId, serverId),
    }),
    windowActive: () => document.visibilityState === 'visible' && document.hasFocus(),
    // Fire and forget: the answer (REACT_ACK_BATCH) comes back as a reactEvent; a batch that did not leave is resent by the lane.
    transmit: (convId, ops) => { void api.action({ type: 'reactBatch', convId, ops }).catch(() => undefined); },
    view: (v) => { void api.action({ type: 'reactView', ...v }).catch(() => undefined); },
    // The lane waits for this before it resends; a refused or failed pull is not an error for it.
    pull: () => api.action({ type: 'reactPull' }).then(() => undefined, () => undefined),
    read: (convId, items) => { void api.action({ type: 'reactRead', convId, ...(items && { items }) }).catch(() => undefined); },
    markPlayed: (convId, seq, rev) => { void api.action({ type: 'markReactionPlayed', convId, seq, rev }).catch(() => undefined); },
    schedule: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    now: () => Date.now(),
    newId: () => crypto.randomUUID(),
  });
  api.onReact?.((event) => reacts.event(event));
  return {
    reacts,
    kind: 'browser',
    snapshot: (convId) => api.snapshot(convId),
    action: (action, convId) => api.action(action, convId),
    loaded: () => api.loaded(),
    ...(api.markRead && { markRead: (convId) => api.markRead!(convId) }),
    ...(api.front && { front: () => api.front!() }),
    ...(api.older && { older: (convId, beforeSeq) => api.older!(convId, beforeSeq) }),
    ...(api.onProgress && { onProgress: (cb) => api.onProgress!(cb) }),
    ...(api.onEngine && { onEngine: (cb) => api.onEngine!(cb) }),
    ...(api.onReact && { onReact: (cb) => api.onReact!(cb) }),
  };
}
