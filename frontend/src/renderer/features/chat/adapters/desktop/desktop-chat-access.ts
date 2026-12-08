import type { DesktopApi } from '@shared/desktop-api';
import type { DesktopChatAccess } from '@renderer/features/chat/application/access/chat-access';
import type { DirectoryPort } from '@renderer/features/chat/application/directory/directory-port';
import { withOfflineTitles, type TitleCache } from '@renderer/features/chat/application/directory/offline-directory';
import { createDesktopDirectory } from './desktop-directory';
import { createPageSubmission, type PageSubmission } from '@renderer/features/chat/application/send/message-submission';
import { createPageReacts, type PageReacts } from '@renderer/features/chat/application/reactions/page-reacts';
import { createPageObserver, withObserverIdentity } from '../page-observer';
import { noteSignalAt } from '@renderer/observe/probe';
import type { ChatStatus } from '@shared/ipc/channels/chat';

export type DesktopSendResult = Awaited<ReturnType<DesktopApi['chat']['send']>>;

/** Desktop access for the renderer: the application ports plus the operations the panel calls directly. */
export interface DesktopRendererAccess extends DesktopChatAccess {
  chat: DesktopApi['chat'];
  settings: DesktopApi['settings'];
  directory: DirectoryPort;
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
  const observer = createPageObserver();
  const reacts: PageReacts = withObserverIdentity(createPageReacts({
    storage: windowStorage(),
    ...(observer.observe && { observe: observer.observe, afterPaint: observer.afterPaint, signalSeen: noteSignalAt }),
    // Fire and forget: the answer (REACT_ACK_BATCH) comes back as a reactEvent; a batch that did not leave is resent by the lane.
    transmit: (convId, ops) => { void api.chat.reactBatch({ convId, ops }).catch(() => undefined); },
    view: (v) => { void api.chat.reactView(v).catch(() => undefined); },
    // The lane waits for this before it resends; a refused or failed pull is not an error for it.
    pull: () => api.chat.reactPull().then(() => undefined, () => undefined),
    markPlayed: (convId, seq, rev) => { void api.chat.markReactionPlayed({ convId, seq, rev }).catch(() => undefined); },
    schedule: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    now: () => Date.now(),
    newId: () => crypto.randomUUID(),
  }), observer);
  api.chat.onReactEvent((event) => reacts.event(event));
  const sender = createPageSubmission<DesktopSendResult>({
    ...(observer.observe && { observe: observer.observe, afterPaint: observer.afterPaint }),
    dispatch: (m) => api.chat.send({ convId: m.convId, body: m.body, clientMsgId: m.clientMsgId, ts: m.ts, ...(m.held && { held: true }) }),
  });
  observer.queues.react = () => reacts.queue();
  observer.queues.send = () => sender.counts();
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

/** Composition root for the Electron renderer: binds the preload API. */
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
    drafts: {
      load: async (convId) => {
        const res = await api.chat.loadDraft({ convId }).catch(() => null);
        return res?.ok ? res.data.text : '';
      },
      save: async (convId, text) => {
        await api.chat.saveDraft({ convId, text }).catch(() => undefined);
      },
    },
    get sender() {
      return wired().sender;
    },
    get reacts() {
      return wired().reacts;
    },
  };
}
