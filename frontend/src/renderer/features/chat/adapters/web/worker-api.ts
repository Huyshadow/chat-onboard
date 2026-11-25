import { MAX_SNAPSHOT_MESSAGES } from '@shared/limits';
import { SESSION_ENDED } from '@shared/domain/auth-copy';
import type { ChatViewMessage, ChatViewReceipts } from '@shared/domain/chat-view';
import { SIGNED_OUT, type WebAction, type WebChatSnapshot } from '@shared/web-chat';
import { FromWorker, type ConversationTitleRow, type ToWorker } from '@shared/web-worker-protocol';
import type { TitleCache } from '@renderer/features/chat/application/offline-directory';
import type { WebChatApi } from './api';

type StatusMessage = Extract<FromWorker, { type: 'status' }>;
type ProgressMessage = Extract<FromWorker, { type: 'progress' }>;

export interface WorkerChatApi extends WebChatApi {
  /** Calls `cb` at once with the latest status, if there is one, and again on every change. */
  onStatus(cb: (s: StatusMessage) => void): () => void;
  useHere(): void;
  /** Every upload progress post from the Worker, as it comes. */
  onProgress(cb: (p: ProgressMessage) => void): () => void;
  /** The chat list kept in the Worker's store, for the offline chat list. */
  titleCache(): TitleCache;
}

/** The page's copy of the Worker's view: it answers `snapshot` locally and mirrors the Worker's snapshots and deltas. */
export function createWorkerChatApi(worker: Pick<Worker, 'postMessage' | 'addEventListener'>): WorkerChatApi {
  let head: Omit<WebChatSnapshot, 'messages'> = SIGNED_OUT;
  let messages = new Map<string, ChatViewMessage>();
  // The reacts each message shows, by conv:seq; merged into the messages handed out (the Worker sends them apart).
  let frames = new Map<string, NonNullable<ChatViewMessage['reacts']>>();
  let titles: ConversationTitleRow[] = [];
  const withFrame = (m: ChatViewMessage): ChatViewMessage => {
    const f = m.seq === null ? undefined : frames.get(`${m.convId}:${m.seq}`);
    return f ? { ...m, reacts: f } : m;
  };
  // `loaded()` hands out one array until a message changes, so what is derived from it can be memoized.
  let loadedList: readonly ChatViewMessage[] | null = null;
  let latest: StatusMessage | null = null;
  const listeners = new Set<(s: StatusMessage) => void>();
  const progressListeners = new Set<(p: ProgressMessage) => void>();
  const waiting = new Map<number, { resolve: (reply: { snapshot: WebChatSnapshot; clientMsgId?: string }) => void; reject: (e: Error) => void; convId: number | undefined }>();
  let nextId = 0;

  const post = (message: ToWorker) => worker.postMessage(message);
  const request = (action: WebAction, convId?: number) => new Promise<{ snapshot: WebChatSnapshot; clientMsgId?: string }>((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject, convId });
    post({ type: 'action', id, action, ...(convId !== undefined && { convId }) });
  });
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
    return {
      ...head, messages: [...sent.slice(-(MAX_SNAPSHOT_MESSAGES - pending.length)), ...pending].map(withFrame),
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
  }

  function receive(message: FromWorker) {
    switch (message.type) {
      case 'snapshot': {
        const replaced = new Set(Object.keys(message.byConv).map(Number));
        const next = new Map([...messages].filter(([, m]) => !replaced.has(m.convId)));
        for (const list of Object.values(message.byConv)) for (const m of list) next.set(m.key, m);
        messages = next;
        loadedList = null;
        const { messages: _flat, ...rest } = message.snapshot;
        // The catalogue comes in its own message; a snapshot never carries it, so it stays.
        head = { ...rest, ...(head.reacts && { reacts: head.reacts }) };
        return;
      }
      case 'delta':
        loadedList = null;
        for (const key of message.remove) messages.delete(key);
        for (const m of message.upsert) messages.set(m.key, m);
        if (message.conversations) head = { ...head, conversations: message.conversations };
        return;
      case 'status':
        if (message.state === 'elsewhere' || message.state === 'error') {
          // The Worker keeps its state; the gate decides what the page shows meanwhile.
        } else if (message.state === 'off' || message.state === 'signedOut') {
          // Sign-out sends no snapshot, so `off` is the page's cue to forget the session; `signedOut` adds why.
          head = message.state === 'signedOut' ? { ...SIGNED_OUT, notice: SESSION_ENDED } : SIGNED_OUT;
          messages = new Map();
          frames = new Map();
          receipts.clear();
          watched = undefined;
          titles = [];
          loadedList = null;
        } else {
          head = { ...head, state: message.state, ...(message.node !== undefined && { node: message.node }) };
        }
        announce(message);
        return;
      case 'titles':
        titles = message.items;
        return;
      case 'reacts':
        head = { ...head, reacts: message.items };
        return;
      case 'receipts':
        receipts.set(message.convId, message.receipts);
        return;
      case 'unread':
        head = { ...head, unread: message.counts };
        return;
      case 'messageReacts':
        frames.set(`${message.convId}:${message.seq}`, message.reacts);
        loadedList = null;
        return;
      case 'reply': {
        const entry = waiting.get(message.id);
        if (!entry) return;
        waiting.delete(message.id);
        if (message.ok) entry.resolve({ snapshot: view(entry.convId), ...(message.clientMsgId !== undefined && { clientMsgId: message.clientMsgId }) });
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
  worker.addEventListener('error', () => fail('The chat worker stopped unexpectedly.'));
  worker.addEventListener('messageerror', () => fail('The chat worker sent a message the page could not read.'));

  return {
    snapshot: (convId) => Promise.resolve(view(convId)),
    loaded: () => (loadedList ??= [...messages.values()].map(withFrame)),
    action(action: WebAction, convId) {
      if (action.type === 'configure') {
        post({ type: 'attach', user: action.user });
        return Promise.resolve(view(convId));
      }
      if (action.type === 'signOut') {
        post({ type: 'signOut', clearLocal: false });
        return Promise.resolve(view(convId));
      }
      return request(action, convId).then((reply) => reply.snapshot);
    },
    async newId() {
      const { clientMsgId } = await request({ type: 'newId' });
      if (clientMsgId === undefined) throw new Error('Chat request failed.');
      return clientMsgId;
    },
    async send(action, convId) {
      const { snapshot, clientMsgId } = await request(action, convId);
      return { snapshot, clientMsgId: clientMsgId ?? action.clientMsgId };
    },
    useHere: () => post({ type: 'useHere' }),
    markRead: (convId) => post({ type: 'read', convId }),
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
  };
}
