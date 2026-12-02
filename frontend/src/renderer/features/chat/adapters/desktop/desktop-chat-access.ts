import type { DesktopApi } from '@shared/desktop-api';
import type { DesktopChatAccess } from '@renderer/features/chat/application/chat-access';
import type { DirectoryPort } from '@renderer/features/chat/application/directory-port';
import { openChatCache } from '../cache/cache-db';
import { createChatSearch } from '../search/search-client';
import { withOfflineTitles, type TitleCache } from '@renderer/features/chat/application/offline-directory';
import { createDesktopDirectory } from './desktop-directory';
import { createPageSubmission, type PageSubmission } from '@renderer/features/chat/application/message-submission';
import { createPageReacts, type PageReacts } from '@renderer/features/chat/application/page-reacts';
import type { ChatStatus } from '@shared/ipc/channels/chat';
import { createReactNotify, type NotificationApi } from '../notify/desktop-notify';

export type DesktopSendResult = Awaited<ReturnType<DesktopApi['chat']['send']>>;

/** Desktop access for the renderer: the application ports plus the operations the panel calls directly. */
export interface DesktopRendererAccess extends DesktopChatAccess {
  chat: DesktopApi['chat'];
  settings: DesktopApi['settings'];
  directory: DirectoryPort;
  search: { create(): ReturnType<typeof createChatSearch> };
  /** v1/2: the Page's client_msg_id clock and held queue (R13: one per window), armed by ENGINE_READY. */
  sender: PageSubmission<DesktopSendResult>;
  /** v1/4: the Page's reaction lane, pending_reacts and overlay (§6.5, R8: one per window). */
  reacts: PageReacts;
}

/** The window's localStorage, or null when the browser blocks it (pending_reacts then lives in memory). */
function windowStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * The window's Page sender and reaction lane. The sender is armed by each ENGINE_READY in the status main keeps and fed each
 * chat's unsent count. The lane learns who is signed in and whether the chat is up from the same status (signed out clears
 * pending_reacts, G2), and what the chat process says about reactions from `reactEvent`.
 */
function desktopSender(api: DesktopApi): { sender: PageSubmission<DesktopSendResult>; reacts: PageReacts; feed(status: ChatStatus): void } {
  // The notification's tap reaches the lane being created here (it runs later, never during the call).
  const reacts: PageReacts = createPageReacts({
    storage: windowStorage(),
    // C3 (spec 6.6, §8.7): the window's own Notification, only when the platform already granted it. A tap shows that chat.
    notify: createReactNotify({
      Notification: typeof Notification === 'undefined' ? undefined : (Notification as unknown as NotificationApi),
      focus: () => window.focus(),
      open: (convId, serverId) => reacts.attention.tapNotification(convId, serverId),
    }),
    windowActive: () => document.visibilityState === 'visible' && document.hasFocus(),
    // Fire and forget: the answer (REACT_ACK_BATCH) comes back as a reactEvent; a batch that did not leave is resent by the lane.
    transmit: (convId, ops) => { void api.chat.reactBatch({ convId, ops }).catch(() => undefined); },
    view: (v) => { void api.chat.reactView(v).catch(() => undefined); },
    // The lane waits for this before it resends; a refused or failed pull is not an error for it.
    pull: () => api.chat.reactPull().then(() => undefined, () => undefined),
    read: (convId, items) => { void api.chat.reactRead({ convId, ...(items && { items }) }).catch(() => undefined); },
    markPlayed: (convId, seq, rev) => { void api.chat.markReactionPlayed({ convId, seq, rev }).catch(() => undefined); },
    schedule: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    now: () => Date.now(),
    newId: () => crypto.randomUUID(),
  });
  api.chat.onReactEvent((event) => reacts.event(event));
  const sender = createPageSubmission<DesktopSendResult>({
    dispatch: (m) => api.chat.send({ convId: m.convId, body: m.body, clientMsgId: m.clientMsgId, ts: m.ts, ...(m.held && { held: true }) }),
  });
  let readyId: number | null = null;
  let counted = new Set<number>();
  const feed = (status: ChatStatus) => {
    reacts.identity(status.state === 'signedOut' || status.user === null || status.device === null ? null : { user: status.user, device: status.device });
    reacts.connection(status.state);
    if (status.engine && status.engine.readyId !== readyId) {
      readyId = status.engine.readyId;
      sender.engineReady(status.engine);
    } else if (!status.engine && readyId !== null) {
      readyId = null;
      sender.engineGone();
    }
    const next = new Set<number>();
    for (const s of status.sends ?? []) {
      sender.sendState(s.convId, s.pending);
      next.add(s.convId);
    }
    for (const convId of counted) if (!next.has(convId)) sender.sendState(convId, 0);
    counted = next;
  };
  api.chat.onStatus(feed);
  void Promise.resolve().then(() => api.chat.status()).then((res) => { if (res?.ok) feed(res.data); }, () => undefined);
  return { sender, reacts, feed };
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
  // Wired on first use: the status it needs is read then (every later read and push feeds it too).
  let sendPath: ReturnType<typeof desktopSender> | null = null;
  const wired = () => (sendPath ??= desktopSender(api));
  return {
    kind: 'desktop',
    chat: {
      ...api.chat,
      // Every status the window reads also arms (or disarms) the Page sender, not only the pushed ones.
      status: async () => {
        const res = await api.chat.status();
        if (res?.ok) wired().feed(res.data);
        return res;
      },
    },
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
    get sender() {
      return wired().sender;
    },
    get reacts() {
      return wired().reacts;
    },
  };
}
