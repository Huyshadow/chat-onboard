import { MAX_SNAPSHOT_MESSAGES } from '@shared/limits';
import { SESSION_ENDED } from '@shared/domain/auth-copy';
import type { ReactEvent } from '@shared/domain/chat-domain';
import { mergeReceipts, type ChatViewEngineEvent, type ChatViewMessage, type ChatViewReceipts } from '@shared/domain/chat-view';
import { observeFromSearch } from '@shared/observe/event';
import { SIGNED_OUT, type WebAction, type WebChatSnapshot } from '@shared/web-chat';
import { FromWorker, type ConversationTitleRow, type ToWorker } from '@shared/web-worker-protocol';
import type { TitleCache } from '@renderer/features/chat/application/offline-directory';
import type { WebChatApi } from './api';
import { reactStillUrls, type ReactStillUrls } from './react-still-urls';

type StatusMessage = Extract<FromWorker, { type: 'status' }>;
type ProgressMessage = Extract<FromWorker, { type: 'progress' }>;

export interface WorkerChatApi extends WebChatApi {
  /** Calls `cb` at once with the latest status, if there is one, and again on every change. */
  onStatus(cb: (s: StatusMessage) => void): () => void;
  useHere(): void;
  /** Every upload progress post from the Worker, as it comes. */
  onProgress(cb: (p: ProgressMessage) => void): () => void;
  onEngine(cb: (e: ChatViewEngineEvent) => void): () => void;
  /** v1/4: what the Worker's engine tells the page's reaction lane, as it comes. */
  onReact(cb: (e: ReactEvent) => void): () => void;
  /** A new Worker replaced a crashed one: attach the signed-in account to it again. */
  reattach(): void;
  /** The chat list kept in the Worker's store, for the offline chat list. */
  titleCache(): TitleCache;
}

/** The page's copy of the Worker's view: it answers `snapshot` locally and mirrors the Worker's snapshots and deltas. */
export function createWorkerChatApi(worker: Pick<Worker, 'postMessage' | 'addEventListener'>, stills: ReactStillUrls = reactStillUrls): WorkerChatApi {
  let head: Omit<WebChatSnapshot, 'messages'> = SIGNED_OUT;
  let messages = new Map<string, ChatViewMessage>();
  let titles: ConversationTitleRow[] = [];
  // `loaded()` hands out one array until a message changes, so what is derived from it can be memoized.
  let loadedList: readonly ChatViewMessage[] | null = null;
  let latest: StatusMessage | null = null;
  const listeners = new Set<(s: StatusMessage) => void>();
  const progressListeners = new Set<(p: ProgressMessage) => void>();
  const engineListeners = new Set<(e: ChatViewEngineEvent) => void>();
  const reactListeners = new Set<(e: ReactEvent) => void>();
  // The running engine's ENGINE_READY, replayed to a listener that comes later; null while none is ready.
  let ready: Extract<ChatViewEngineEvent, { type: 'ready' }> | null = null;
  const sendCounts = new Map<number, number>();
  const engine = (e: ChatViewEngineEvent) => { for (const cb of engineListeners) cb(e); };
  const engineGone = () => {
    if (!ready) return;
    ready = null;
    sendCounts.clear();
    engine({ type: 'gone' });
  };
  const waiting = new Map<number, { resolve: (s: WebChatSnapshot) => void; reject: (e: Error) => void; convId: number | undefined }>();
  const olderWaiting = new Map<number, { resolve: (r: { more: boolean }) => void; reject: (e: Error) => void }>();
  // Per conversation, the oldest seq "Load older" brought in: the view keeps every sent row from there up, past the
  // snapshot limit, so a second "Load older" pages on from it instead of asking for rows the view has cut.
  const olderFloor = new Map<number, number>();
  let nextId = 0;
  // The account the page attached the Worker to, so a replacement Worker (after a crash) gets it too.
  let attached: string | null = null;

  const post = (message: ToWorker) => worker.postMessage(message);
  // ?observe=1 on the page (the test harness) tells the Worker to log its reaction events; nothing is added otherwise.
  const attachMessage = (user: string): ToWorker => {
    const observe = observeFromSearch(globalThis.location?.search);
    return { type: 'attach', user, ...(observe && { observe }) };
  };
  // The receipts of the conversation the page last asked a snapshot of: the one it shows.
  const receipts = new Map<number, ChatViewReceipts | null>();
  let watched: number | undefined;

  function view(convId?: number): WebChatSnapshot {
    if (convId !== undefined && convId !== watched && head.user !== null) {
      watched = convId;
      post({ type: 'receipts', convId });
    }
    const own = [...messages.values()].filter((m) => convId === undefined || m.convId === convId);
    const pending = own.filter((m) => m.state !== 'sent');
    const sent = own.filter((m) => m.state === 'sent').sort((a, b) => a.convId - b.convId || a.seq! - b.seq!);
    const floor = convId === undefined ? undefined : olderFloor.get(convId);
    const cut = Math.max(0, sent.length - (MAX_SNAPSHOT_MESSAGES - pending.length));
    const from = floor === undefined ? cut : Math.min(cut, Math.max(0, sent.findIndex((m) => m.seq! >= floor)));
    return {
      ...head, messages: [...sent.slice(from), ...pending],
      ...(convId !== undefined && receipts.get(convId) && { receipts: receipts.get(convId) }),
    };
  }

  function announce(status: StatusMessage) {
    latest = status;
    for (const cb of listeners) cb(status);
  }

  function fail(message: string) {
    announce({ type: 'status', state: 'error', message });
    for (const [id, entry] of waiting) {
      waiting.delete(id);
      entry.reject(new Error(message));
    }
    for (const [id, entry] of olderWaiting) {
      olderWaiting.delete(id);
      entry.reject(new Error(message));
    }
  }

  function receive(message: FromWorker) {
    switch (message.type) {
      case 'snapshot': {
        const replaced = new Set(Object.keys(message.byConv).map(Number));
        for (const convId of replaced) olderFloor.delete(convId);
        const next = new Map([...messages].filter(([, m]) => !replaced.has(m.convId)));
        for (const list of Object.values(message.byConv)) for (const m of list) next.set(m.key, m);
        messages = next;
        loadedList = null;
        const { messages: _flat, ...rest } = message.snapshot;
        // The catalogue comes in its own message; a snapshot never carries it, so it stays.
        head = { ...rest, ...(head.reacts && { reacts: head.reacts }), ...(head.reactUploads && { reactUploads: head.reactUploads }) };
        return;
      }
      case 'delta':
        loadedList = null;
        for (const key of message.remove) messages.delete(key);
        for (const m of message.upsert) messages.set(m.key, m);
        if (message.conversations) head = { ...head, conversations: message.conversations };
        return;
      case 'engineReady':
        ready = { type: 'ready', last: message.last, serverOffset: message.serverOffset, unsent: message.unsent };
        sendCounts.clear();
        engine(ready);
        return;
      case 'sendState':
        if (message.pending > 0) sendCounts.set(message.convId, message.pending);
        else sendCounts.delete(message.convId);
        engine({ type: 'sendState', convId: message.convId, pending: message.pending, sendState: message.sendState, ...(message.retryAfterMs !== undefined && { retryAfterMs: message.retryAfterMs }) });
        return;
      case 'status':
        // The engine is gone with its session: new messages are held until the next ENGINE_READY.
        if (message.state === 'off' || message.state === 'signedOut' || message.state === 'elsewhere' || message.state === 'error') engineGone();
        if (message.state === 'elsewhere' || message.state === 'error') {
          // The Worker keeps its state; the gate decides what the page shows meanwhile.
        } else if (message.state === 'off' || message.state === 'signedOut') {
          // Sign-out sends no snapshot, so `off` is the page's cue to forget the session; `signedOut` adds why.
          head = message.state === 'signedOut' ? { ...SIGNED_OUT, notice: SESSION_ENDED } : SIGNED_OUT;
          messages = new Map();
          olderFloor.clear();
          receipts.clear();
          watched = undefined;
          titles = [];
          loadedList = null;
          stills.clear();
        } else {
          head = { ...head, state: message.state, ...(message.node !== undefined && { node: message.node }) };
        }
        announce(message);
        return;
      case 'titles':
        titles = message.items;
        return;
      case 'reactStills':
        for (const { mediaId, still } of message.items) stills.add(mediaId, still);
        return;
      case 'reacts':
        head = { ...head, reacts: message.items };
        stills.keep(message.items.flatMap((r) => (r.stillMediaId ? [r.stillMediaId] : [])));
        return;
      case 'reactUploads':
        head = { ...head, reactUploads: message.items };
        return;
      case 'receipts':
        receipts.set(message.convId, mergeReceipts(receipts.get(message.convId), message.receipts));
        return;
      case 'unread':
        head = { ...head, unread: message.counts, reactUnread: message.reactCounts ?? {}, reactLast: message.reactLast ?? {} };
        return;
      case 'reactEvent':
        for (const cb of reactListeners) cb(message.event);
        return;
      case 'older': {
        const entry = olderWaiting.get(message.id);
        if (!entry) return;
        olderWaiting.delete(message.id);
        const oldest = message.messages.find((m) => m.seq !== null)?.seq;
        if (oldest !== undefined && oldest !== null) {
          olderFloor.set(message.convId, Math.min(olderFloor.get(message.convId) ?? Number.POSITIVE_INFINITY, oldest));
          for (const m of message.messages) messages.set(m.key, m);
          loadedList = null;
        }
        entry.resolve({ more: message.more });
        return;
      }
      case 'reply': {
        const older = olderWaiting.get(message.id);
        if (older) {
          olderWaiting.delete(message.id);
          older.reject(new Error(message.error ?? 'Chat request failed.'));
          return;
        }
        const entry = waiting.get(message.id);
        if (!entry) return;
        waiting.delete(message.id);
        if (message.ok) entry.resolve(view(entry.convId));
        else entry.reject(new Error(message.error ?? 'Chat request failed.'));
        return;
      }
      case 'progress':
        for (const cb of progressListeners) cb(message);
    }
  }

  worker.addEventListener('message', (event) => {
    const parsed = FromWorker.safeParse((event as MessageEvent<unknown>).data);
    if (parsed.success) receive(parsed.data);
  });
  worker.addEventListener('error', () => { engineGone(); fail('The chat worker stopped unexpectedly.'); });
  worker.addEventListener('messageerror', () => fail('The chat worker sent a message the page could not read.'));

  return {
    snapshot: (convId) => Promise.resolve(view(convId)),
    loaded: () => (loadedList ??= [...messages.values()]),
    action(action: WebAction, convId) {
      if (action.type === 'configure') {
        attached = action.user;
        post(attachMessage(action.user));
        return Promise.resolve(view(convId));
      }
      if (action.type === 'signOut') {
        attached = null;
        post({ type: 'signOut', clearLocal: false });
        return Promise.resolve(view(convId));
      }
      return new Promise((resolve, reject) => {
        const id = nextId++;
        waiting.set(id, { resolve, reject, convId });
        post({ type: 'action', id, action, ...(convId !== undefined && { convId }) });
      });
    },
    older(convId, beforeSeq) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        olderWaiting.set(id, { resolve, reject });
        post({ type: 'older', id, convId, beforeSeq });
      });
    },
    useHere: () => post({ type: 'useHere' }),
    reattach: () => { if (attached !== null) post(attachMessage(attached)); },
    markRead: (convId) => post({ type: 'read', convId }),
    front: () => post({ type: 'front' }),
    titleCache: () => ({
      save(items) {
        titles = items;
        post({ type: 'titles', items });
      },
      load: () => titles,
    }),
    onStatus(cb) {
      listeners.add(cb);
      if (latest) cb(latest);
      return () => { listeners.delete(cb); };
    },
    onProgress(cb) {
      progressListeners.add(cb);
      return () => { progressListeners.delete(cb); };
    },
    onReact(cb) {
      reactListeners.add(cb);
      return () => { reactListeners.delete(cb); };
    },
    onEngine(cb) {
      engineListeners.add(cb);
      if (ready) {
        cb(ready);
        for (const [convId, pending] of sendCounts) cb({ type: 'sendState', convId, pending });
      }
      return () => { engineListeners.delete(cb); };
    },
  };
}
