import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopApi } from '../shared/desktop-api';
import { reactionConfigFromArgv } from '../shared/reaction-config';
import { CHANNELS, EVENTS, type ChannelName, type EventName } from '../shared/ipc/channel-names';
import { chatKeepTitles, chatKeptTitles, chatLoadDraft, chatSaveDraft, chatSearch, chatConversations, chatDiscard, chatMarkRead, chatReceipts, chatHistory, chatReactBatch, chatReactView, chatReactPull, chatMarkReactionPlayed, chatReactUpload, chatReactUploads, chatReactDismiss, chatReactDelete, chatWantReactPart, chatPrefetchReactParts, chatMessages, chatRetry, chatSend } from '../shared/ipc/channels/chat';
import type { PortChannel } from '../shared/ipc/chat-port';
import type { ResultOf } from '../shared/ipc/contract';
import type { RequestEnvelopeShape } from '../shared/ipc/errors';
import type { ChatStatus, chatLogin, chatStatus } from '../shared/ipc/channels/chat';
import type { SettingsView } from '../shared/ipc/channels/settings';
import type { DalWindowChannel } from '../shared/ipc/dal';
import { createPortClient } from '../shared/ipc/port-client';

function invoke<T>(channel: ChannelName, payload: unknown): Promise<T> {
  const envelope: RequestEnvelopeShape = { correlationId: crypto.randomUUID(), payload };
  return ipcRenderer.invoke(channel, envelope).catch(() => ({
    ok: false,
    error: { code: 'E_INTERNAL', message: 'IPC transport failure', retryable: false },
    correlationId: envelope.correlationId,
  })) as Promise<T>;
}

function subscribe<T>(event: EventName, listener: (payload: T) => void): () => void {
  // The IpcRendererEvent is dropped: its .sender is ipcRenderer itself, which would hand the page raw IPC.
  const wrapped = (_event: unknown, payload: T) => listener(payload);
  ipcRenderer.on(event, wrapped);
  return () => {
    ipcRenderer.removeListener(event, wrapped);
  };
}

const unavailable = { code: 'E_CHAT_UNAVAILABLE', message: 'Chat is not responding' };

let opening: Promise<boolean> | null = null;
function openPortOnce(): Promise<boolean> {
  opening ??= invoke<{ ok: boolean }>(CHANNELS.chatOpenPort, undefined)
    .then((reply) => reply.ok)
    .finally(() => {
      opening = null;
    });
  return opening;
}

// The ports stay in here: the page only ever sees window.desktop.
const chatPort = createPortClient({ requestPort: openPortOnce, unavailable });
let dalPort = createPortClient({ requestPort: openPortOnce, unavailable });
let sessionGeneration = 0;
let configuring = 0;
let activeIdentity: string | null | undefined;
let expectedSession: string | null | undefined;

function invalidateDal(): void {
  sessionGeneration++;
  dalPort.close();
  dalPort = createPortClient({ requestPort: openPortOnce, unavailable });
}

function observeIdentity(next: string | null): void {
  const staleSession = expectedSession != null && (next === null || !expectedSession.startsWith(`${next}@`));
  if ((activeIdentity !== undefined && activeIdentity !== next) || staleSession) {
    invalidateDal();
    expectedSession = next === null ? null : undefined;
  }
  activeIdentity = next;
}

// Observe main independently of the page's subscriptions: another window can configure chat.
ipcRenderer.on(EVENTS.chatStatusChanged, (_event, status: ChatStatus) => {
  observeIdentity(status.user);
});
ipcRenderer.on(EVENTS.settingsChanged, (_event, view: SettingsView) => {
  const chat = view.settings.chat;
  const next = chat ? `${chat.user}@${chat.device}` : null;
  if (expectedSession !== next) invalidateDal();
  expectedSession = next;
  activeIdentity = chat ? chat.user : null;
});

ipcRenderer.on(EVENTS.chatPort, (event, payload: unknown) => {
  const port = event.ports[0];
  if (payload !== null && port) chatPort.attach(port);
  else chatPort.detach();
});
ipcRenderer.on(EVENTS.dalPort, (event, payload: unknown) => {
  const port = event.ports[0];
  if (payload === null || !port) { invalidateDal(); return; }
  const session = (payload as { session?: unknown }).session;
  const wrongIdentity = activeIdentity !== undefined && (activeIdentity === null || typeof session !== 'string' || !session.startsWith(`${activeIdentity}@`));
  if (configuring > 0 || typeof session !== 'string' || wrongIdentity || (expectedSession !== undefined && session !== expectedSession)) {
    port.close();
    return;
  }
  expectedSession = session;
  dalPort.attach(port);
});

function chatCall<C extends PortChannel>(channel: C, payload: unknown): Promise<ResultOf<C>> {
  return chatPort.call(channel, payload, crypto.randomUUID());
}

async function dalCall<C extends DalWindowChannel>(channel: C, payload: unknown): Promise<ResultOf<C>> {
  // Capture before entering the client's no-port queue; invalidation also discards that queue.
  const generation = sessionGeneration;
  const correlationId = crypto.randomUUID();
  const failed = { ok: false as const, error: { ...unavailable, code: 'E_CHAT_UNAVAILABLE' as const, retryable: true }, correlationId };
  if (configuring > 0) return failed;
  const result = await dalPort.call(channel, payload, correlationId);
  return generation === sessionGeneration ? result : failed;
}

async function transition<T>(work: () => Promise<T>, identity?: string | null): Promise<T> {
  configuring++;
  invalidateDal();
  try {
    const result = await work();
    if ((result as { ok?: boolean }).ok && identity !== undefined) observeIdentity(identity);
    return result;
  } finally { configuring--; }
}

const desktop: DesktopApi = {
  reactionConfig: reactionConfigFromArgv(process.argv),
  power: {
    current: () => invoke(CHANNELS.powerCurrent, undefined),
    onSignals: (listener) => subscribe(EVENTS.powerSignals, listener),
  },
  app: {
    getInfo: () => invoke(CHANNELS.appGetInfo, undefined),
  },
  perf: {
    rendererReady: ({ firstRenderMs, interactiveMs }) => invoke(CHANNELS.perfRendererReady, { firstRenderMs, interactiveMs }),
  },
  settings: {
    get: () => invoke(CHANNELS.settingsGet, undefined),
    update: (patch) => invoke(CHANNELS.settingsUpdate, patch),
    onChanged: (listener) => subscribe(EVENTS.settingsChanged, listener),
  },
  chat: {
    status: async () => {
      const result = await invoke<ResultOf<typeof chatStatus>>(CHANNELS.chatStatus, undefined);
      if (result.ok) observeIdentity(result.data.user);
      return result;
    },
    // Who signed in is read from the status that follows: the reply names no one, and a refused login changes nothing.
    login: ({ login, password, server }) =>
      transition(async () => {
        const result = await invoke<ResultOf<typeof chatLogin>>(CHANNELS.chatLogin, { login, password, ...(server !== undefined && { server }) });
        if (result.ok && result.data.ok) {
          const status = await invoke<ResultOf<typeof chatStatus>>(CHANNELS.chatStatus, undefined);
          if (status.ok) observeIdentity(status.data.user);
        }
        return result;
      }),
    logout: () => transition(() => invoke(CHANNELS.chatLogout, undefined), null),
    tryAgain: () => transition(() => invoke(CHANNELS.chatTryAgain, undefined)),
    // Account-service calls made by main with the access token: the page never holds one.
    searchUsers: ({ query }) => invoke(CHANNELS.chatSearchUsers, { query }),
    createConversation: ({ kind, title, members }) => invoke(CHANNELS.chatCreateConversation, { kind, title, members }),
    conversationTitles: () => invoke(CHANNELS.chatConversationTitles, undefined),
    reactPartText: ({ localPath }) => invoke(CHANNELS.chatReactPartText, { localPath }),
    presence: ({ users }) => invoke(CHANNELS.chatPresence, { users }),
    conversations: () => dalCall(chatConversations, undefined),
    messages: ({ convId, beforeSeq, limit }) => dalCall(chatMessages, { convId, beforeSeq, limit }),
    loadDraft: ({ convId }) => dalCall(chatLoadDraft, { convId }),
    saveDraft: ({ convId, text }) => dalCall(chatSaveDraft, { convId, text }),
    keptTitles: () => dalCall(chatKeptTitles, undefined),
    keepTitles: ({ items }) => dalCall(chatKeepTitles, { items }),
    search: ({ query }) => dalCall(chatSearch, { query }),
    send: ({ convId, body, clientMsgId, ts, held }) => chatCall(chatSend, { convId, body, clientMsgId, ts, ...(held && { held }) }),
    markRead: (convId) => chatCall(chatMarkRead, { convId }),
    receipts: (convId) => chatCall(chatReceipts, { convId }),
    history: ({ convId, older, beforeSeq }) => chatCall(chatHistory, { convId, older, ...(beforeSeq !== undefined && { beforeSeq }) }),
    reactBatch: ({ convId, ops }) => chatCall(chatReactBatch, { convId, ops }),
    reactView: ({ active, open, visible }) => chatCall(chatReactView, { active, open, visible }),
    reactPull: () => chatCall(chatReactPull, undefined),
    markReactionPlayed: ({ convId, seq, rev }) => chatCall(chatMarkReactionPlayed, { convId, seq, rev }),
    reactUpload: (pick) => chatCall(chatReactUpload, pick),
    reactUploads: () => chatCall(chatReactUploads, undefined),
    reactDismiss: (req) => chatCall(chatReactDismiss, req),
    reactDelete: (req) => chatCall(chatReactDelete, req),
    wantReactPart: (req) => chatCall(chatWantReactPart, req),
    prefetchReactParts: (req) => chatCall(chatPrefetchReactParts, req),
    onReactLibraryChanged: (listener) => subscribe(EVENTS.chatReactLibraryChanged, listener),
    attach: ({ convId, clientMsgId, ts, caption }) => invoke(CHANNELS.chatAttach, { convId, clientMsgId, ts, caption }),
    saveAttachment: (mediaId) => invoke(CHANNELS.chatSaveAttachment, { mediaId }),
    discard: (clientMsgId) => chatCall(chatDiscard, { clientMsgId }),
    retry: (clientMsgId) => chatCall(chatRetry, { clientMsgId }),
    resetData: () => transition(() => invoke(CHANNELS.chatResetData, undefined)),
    onUploadProgress: (listener) => subscribe(EVENTS.chatUploadProgress, listener),
    onStatus: (listener) => subscribe(EVENTS.chatStatusChanged, listener),
    onChanged: (listener) => subscribe(EVENTS.chatChanged, listener),
    onReactEvent: (listener) => subscribe(EVENTS.chatReactEvent, listener),
  },
};

contextBridge.exposeInMainWorld('desktop', desktop);
