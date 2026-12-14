import type { DesktopApi } from '@shared/desktop-api';
import { withOfflineTitles, type TitleCache } from '@renderer/features/chat/application/directory/offline-directory';
import { createDesktopDirectory } from './desktop-directory';
import { createPageSubmission, type PageSubmission } from '@renderer/features/chat/application/send/message-submission';
import { createSenderArming } from '@renderer/features/chat/application/send/sender-arming';
import { createPageReacts, type PageReacts } from '@renderer/features/chat/application/reactions/page-reacts';
import { createPageObserver, withObserverIdentity } from '../page-observer';
import { createPageProbe } from '@renderer/observe/probe';
import type { PageProbe } from '../../ports/page-probe';
import type { ChatStatus } from '../../ports/desktop-chat';
import type { DesktopRendererAccess, DesktopSendResult } from '../../ports/desktop-access';

/** The window's localStorage, or null when the browser blocks it (pending_reacts then lives in memory). */
function windowStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * The window's Page sender and reaction lane. What arms them from each status (ENGINE_READY, signed in or out, the unsent counts) is
 * application/send/sender-arming.ts; this wires it to the preload bridge, feeding it every pushed and every read status.
 */
/** The latest draft save the window started; saves share one port to the DB process, so it settles after every earlier one. */
interface DraftSaves {
  last: Promise<unknown>;
}

function desktopSender(api: DesktopApi, probe: PageProbe, draftSaves: DraftSaves): { sender: PageSubmission<DesktopSendResult>; reacts: PageReacts; feed(status: ChatStatus): void } {
  const observer = createPageObserver(undefined, { probe });
  const reacts: PageReacts = withObserverIdentity(createPageReacts({
    storage: windowStorage(),
    ...(observer.observe && { observe: observer.observe, afterPaint: observer.afterPaint, signalSeen: probe.noteSignalAt }),
    // Fire and forget: the answer (REACT_ACK_BATCH) comes back as a reactEvent; a batch that did not leave is resent by the lane.
    transmit: (convId, ops) => { void api.chat.reactBatch({ convId, ops }).catch(() => undefined); },
    view: (v) => { void api.chat.reactView(v).catch(() => undefined); },
    // The lane waits for this before it resends; a refused or failed pull is not an error for it.
    pull: () => api.chat.reactPull().then(() => undefined, () => undefined),
    markPlayed: (convId, seq, rev) => { void api.chat.markReactionPlayed({ convId, seq, rev }).catch(() => undefined); },
    schedule: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    now: () => Date.now(),
  }), observer);
  api.chat.onReactEvent((event) => reacts.event(event));
  let handOver: Promise<unknown> = Promise.resolve();
  const sender = createPageSubmission<DesktopSendResult>({
    ...(observer.observe && { observe: observer.observe, afterPaint: observer.afterPaint }),
    // Gate 4: a message goes to the chat process only after the draft saves started before it committed, so its row
    // (which drops the draft) is never written before the draft. One chain keeps the hand-overs in id order.
    dispatch: (m) => {
      const ready = handOver.then(() => draftSaves.last);
      handOver = ready;
      return ready.then(() => api.chat.send({ convId: m.convId, body: m.body, clientMsgId: m.clientMsgId, ts: m.ts, ...(m.held && { held: true }) }));
    },
  });
  observer.queues.react = () => reacts.queue();
  observer.queues.send = () => sender.counts();
  const feed = createSenderArming(sender, reacts);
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
export function createDesktopChatAccess(api: DesktopApi, probe: PageProbe = createPageProbe()): DesktopRendererAccess {
  // Wired on first use: the status it needs is read then (every later read and push feeds it too).
  let sendPath: ReturnType<typeof desktopSender> | null = null;
  const draftSaves: DraftSaves = { last: Promise.resolve() };
  const wired = () => (sendPath ??= desktopSender(api, probe, draftSaves));
  return {
    kind: 'desktop',
    chat: {
      // Every status the window reads also arms (or disarms) the Page sender, not only the pushed ones.
      status: async () => {
        const res = await api.chat.status();
        if (res?.ok) wired().feed(res.data);
        return res;
      },
      onStatus: (listener) => api.chat.onStatus(listener),
      login: (req) => api.chat.login(req),
      logout: () => api.chat.logout(),
      tryAgain: () => api.chat.tryAgain(),
      resetData: () => api.chat.resetData(),
      conversations: () => api.chat.conversations(),
      onChanged: (listener) => api.chat.onChanged(listener),
      search: (req) => api.chat.search(req),
      attach: (req) => api.chat.attach(req),
      onUploadProgress: (listener) => api.chat.onUploadProgress(listener),
      retry: (clientMsgId) => api.chat.retry(clientMsgId),
      discard: (clientMsgId) => api.chat.discard(clientMsgId),
      saveAttachment: (mediaId) => api.chat.saveAttachment(mediaId),
      reactUploads: () => api.chat.reactUploads(),
      reactUpload: (req) => api.chat.reactUpload(req),
      reactDismiss: (req) => api.chat.reactDismiss(req),
      reactDelete: (req) => api.chat.reactDelete(req),
      reactPartText: (req) => api.chat.reactPartText(req),
      wantReactPart: (req) => api.chat.wantReactPart(req),
      prefetchReactParts: (req) => api.chat.prefetchReactParts(req),
      onReactLibraryChanged: (listener) => api.chat.onReactLibraryChanged(listener),
    },
    settings: {
      get: () => api.settings.get(),
      update: (patch) => api.settings.update(patch),
      onChanged: (listener) => api.settings.onChanged(listener),
    },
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
        const saved = api.chat.saveDraft({ convId, text }).catch(() => undefined);
        draftSaves.last = saved;
        await saved;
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
