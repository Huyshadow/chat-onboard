import { FromChat, type AttachOp, type ChatIdentity, type ToChat } from '@chat/adapters/port/port-protocol';
import { createCrashBreaker } from '@platform/crash-breaker';
import { createEmitter } from '@platform/emitter';
import { relayWorkerLog, type Logger } from '@platform/logger';
import type { ChatSendStateView, EngineReadyView } from '@shared/domain/chat-session-domain';

export interface ChatLink {
  /** transfer: MessagePorts that travel with the message (Electron's MessagePortMain; opaque here). */
  post(message: ToChat, transfer?: unknown[]): void;
  onMessage(listener: (raw: unknown) => void): void;
  onExit(listener: (code: number) => void): void;
  kill(): void;
}

export type HostState = 'off' | 'offline' | 'connecting' | 'syncing' | 'online' | 'unavailable' | 'storage_full' | 'sync_failed';
export interface HostStatus {
  state: HostState;
  node: string | null;
  pending: number;
  mediaBase: string | null;
  engine?: EngineReadyView | null;
  sends?: ChatSendStateView[];
}
export type ChatReplyCode = 'E_CHAT_NOT_CONFIGURED' | 'E_CHAT_UNAVAILABLE' | 'E_MEDIA_UNAVAILABLE' | 'E_ATTACHMENT_UNREADABLE';
export type ChatReply = { ok: true; data: unknown } | { ok: false; code: ChatReplyCode };
export type ReactEventOut = Extract<FromChat, { type: 'reactEvent' }>['event'];

export interface UploadProgress {
  clientMsgId: string;
  done: number;
  total: number;
}

/** Restart after a chat process crash: 1, 2, 5 s (spec §6.3 crash recovery). */
export const RESTART_LADDER_MS = [1_000, 2_000, 5_000] as const;

export interface ChatHostOptions {
  spawn(): ChatLink;
  log: Logger;
  /** The account's access token, for the worker's HELLO. A rejection with `code` 'session_ended' is relayed as such. */
  getToken(): Promise<string>;
  newId?: () => string;
  now?: () => number;
  requestTimeoutMs?: number;
  /** v1/2 Task 9: the wait before restart n after a crash (1, 2, 5 s); the last repeats. */
  restartLadderMs?: readonly number[];
  drainTimeoutMs?: number;
  breaker?: { maxCrashes: number; windowMs: number };
  changedCoalesceMs?: number;
  schedule?(fn: () => void, ms: number): () => void;
}

export interface ChatHost {
  configure(target: { identity: ChatIdentity } | null): Promise<void>;
  request(op: AttachOp, correlationId: string): Promise<ChatReply>;
  status(): HostStatus;
  onStatus(listener: (status: HostStatus) => void): () => void;
  onChanged(listener: (convId: number) => void): () => void;
  onUploadProgress(listener: (progress: UploadProgress) => void): () => void;
  /** v1/4: what the Engine tells the Page's reaction lane (a REACT batch's ACK, a saved set, caught up, my message ACKed). */
  onReactEvent(listener: (event: ReactEventOut) => void): () => void;
  onReactLibraryChanged(listener: () => void): () => void;
  /** The worker has no port into the DB process and wants one brokered. */
  onNeedDal(listener: () => void): () => void;
  reconnectNow(): void;
  /** A window got focus: the worker's engine asks getDifference. */
  front(): void;
  /** Hands a channel end to the running worker: a window's (peerId is its id) or the DB process's; false when there is none. */
  attachPort(port: unknown, role: 'renderer' | 'dal', portId: string, peerId: number): boolean;
  /** up: a new worker has its start and can take ports. down: the worker is gone, and so is every port into it. */
  onLink(listener: (up: boolean) => void): () => void;
  /** Stop the client, wait for the store to flush (bounded), then kill the process. */
  dispose(): Promise<void>;
}

export function createChatHost(opts: ChatHostOptions): ChatHost {
  const { log } = opts;
  const newId = opts.newId ?? (() => crypto.randomUUID());
  const now = opts.now ?? Date.now;
  const requestTimeoutMs = opts.requestTimeoutMs ?? 2_500;
  const restartLadderMs = opts.restartLadderMs ?? RESTART_LADDER_MS;
  // No cooldown: a chat process that keeps dying stays down until the user signs in again. Four crashes in a minute:
  // restarts after 1, 2 and 5 s, then the fourth one trips it.
  const breaker = createCrashBreaker({ ...(opts.breaker ?? { maxCrashes: 4, windowMs: 60_000 }), now });
  const drainTimeoutMs = opts.drainTimeoutMs ?? 2_000;
  const changedCoalesceMs = opts.changedCoalesceMs ?? 40;
  const schedule =
    opts.schedule ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    });
  const changedHeld = new Map<number, () => void>();
  const drainWaiters = new Map<number, () => void>();
  const draining = new Set<Promise<void>>();

  let target: { identity: ChatIdentity } | null = null;
  let link: ChatLink | null = null;
  let generation = 0;
  let disposed = false;
  let restartTimer: (() => void) | null = null;
  let current: HostStatus = { state: 'off', node: null, pending: 0, mediaBase: null };
  const pending = new Map<string, { resolve(reply: ChatReply): void; timer: NodeJS.Timeout }>();
  const listenerFailed = (err: unknown) => log.error('chat.listener_failed', { err });
  const statusEvents = createEmitter<HostStatus>(listenerFailed);
  const changedEvents = createEmitter<number>(listenerFailed);
  const progressEvents = createEmitter<UploadProgress>(listenerFailed);
  const reactEvents = createEmitter<ReactEventOut>(listenerFailed);
  const reactLibraryEvents = createEmitter<void>(listenerFailed);
  const linkEvents = createEmitter<boolean>(listenerFailed);
  const needDalEvents = createEmitter<void>(listenerFailed);
  const announceLink = (up: boolean) => linkEvents.emit(up);
  const announceChanged = (convId: number) => changedEvents.emit(convId);

  // ENGINE_READY of the running engine (null while none is ready) and its chats' send states, kept apart from the
  // connection fields so every status the windows read carries them.
  let engine: EngineReadyView | null = null;
  let readyIds = 0;
  const sends = new Map<number, ChatSendStateView>();
  const view = (): HostStatus => ({ ...current, engine, sends: [...sends.values()] });

  function setStatus(next: HostStatus) {
    current = next;
    statusEvents.emit(view());
  }

  function engineGone() {
    engine = null;
    sends.clear();
  }

  function settle(requestId: string, reply: ChatReply) {
    const p = pending.get(requestId);
    if (!p) return;
    pending.delete(requestId);
    clearTimeout(p.timer);
    p.resolve(reply);
  }

  function failPending() {
    for (const id of [...pending.keys()]) settle(id, { ok: false, code: 'E_CHAT_UNAVAILABLE' });
  }

  // Only the worker that asked is answered: a replaced one is gone, and its ids mean nothing to the next.
  function answerToken(gen: number, l: ChatLink | null, reply: ToChat) {
    if (gen === generation && l !== null && l === link) l.post(reply);
  }

  function onMessage(gen: number, raw: unknown) {
    const parsed = FromChat.safeParse(raw);
    if (!parsed.success) {
      log.warn('chat.bad_worker_message');
      return;
    }
    const m = parsed.data;
    // A draining worker is already retired from `generation`, but its 'stopped' is exactly what we wait for.
    if (m.type === 'stopped') {
      drainWaiters.get(gen)?.();
      return;
    }
    if (gen !== generation) return;
    switch (m.type) {
      case 'ready':
        return;
      case 'status': {
        // The worker posts its status after every changed, so most of these repeat the last one.
        const { mediaBase } = m;
        if (m.state === current.state && m.node === current.node && m.pending === current.pending && mediaBase === current.mediaBase) return;
        setStatus({ state: m.state, node: m.node, pending: m.pending, mediaBase });
        return;
      }
      case 'changed': {
        const { convId } = m;
        if (changedHeld.has(convId)) return;
        changedHeld.set(
          convId,
          schedule(() => {
            changedHeld.delete(convId);
            announceChanged(convId);
          }, changedCoalesceMs),
        );
        return;
      }
      case 'engineReady':
        engine = { readyId: ++readyIds, last: m.last, serverOffset: m.serverOffset, unsent: m.unsent };
        statusEvents.emit(view());
        return;
      case 'sendState':
        if (m.pending === 0 && m.sendState === 'idle') sends.delete(m.convId);
        else sends.set(m.convId, { convId: m.convId, pending: m.pending, sendState: m.sendState, ...(m.retryAfterMs !== undefined && { retryAfterMs: m.retryAfterMs }) });
        statusEvents.emit(view());
        return;
      case 'tokenRequest': {
        const l = link;
        const { id } = m;
        opts.getToken().then(
          (token) => answerToken(gen, l, { type: 'token', id, token }),
          (err: unknown) => answerToken(gen, l, { type: 'tokenError', id, code: (err as { code?: unknown } | null)?.code === 'session_ended' ? 'session_ended' : 'unavailable' }),
        );
        return;
      }
      case 'needDal':
        needDalEvents.emit();
        return;
      case 'uploadProgress':
        progressEvents.emit({ clientMsgId: m.clientMsgId, done: m.done, total: m.total });
        return;
      case 'reactEvent':
        reactEvents.emit(m.event);
        return;
      case 'reactLibraryChanged':
        reactLibraryEvents.emit();
        return;
      case 'reply':
        if (m.ok) settle(m.requestId, { ok: true, data: m.data });
        // E_INTERNAL (or no code) stays the generic "chat is not responding"; the page never sees an internal code.
        else settle(m.requestId, { ok: false, code: m.code === undefined || m.code === 'E_INTERNAL' ? 'E_CHAT_UNAVAILABLE' : m.code });
        return;
      case 'log':
        relayWorkerLog(log, 'chat', m);
        return;
    }
  }

  function spawn() {
    const gen = ++generation;
    const l = opts.spawn();
    link = l;
    l.onMessage((raw) => onMessage(gen, raw));
    l.onExit((code) => {
      drainWaiters.get(gen)?.();
      if (gen !== generation) return;
      link = null;
      generation++;
      failPending();
      engineGone();
      announceLink(false);
      if (disposed || target === null) return;
      const tripped = breaker.record();
      log.error('chat.worker_exited', { code, crashes: tripped ? opts.breaker?.maxCrashes ?? 4 : breaker.recent });
      if (tripped) {
        setStatus({ state: 'unavailable', node: null, pending: current.pending, mediaBase: null });
        return;
      }
      setStatus({ state: 'offline', node: null, pending: current.pending, mediaBase: null });
      // Restarting re-opens the store from disk: the new engine posts ENGINE_READY with the unsent rows and resends
      // only what the server lacks (spec §6.3, D3). Crash n inside the breaker's window waits the ladder's step n.
      const delay = restartLadderMs[Math.min(Math.max(breaker.recent, 1), restartLadderMs.length) - 1] ?? 1_000;
      restartTimer = schedule(() => {
        restartTimer = null;
        if (target && !link && !disposed) start();
      }, delay);
    });
  }

  function start() {
    if (!target) return;
    const fresh = !link;
    if (fresh) spawn();
    link!.post({ type: 'start', identity: target.identity });
    // Ports go after start, so the worker never holds a port into a runtime with no session.
    if (fresh) announceLink(true);
  }

  async function shutdown(): Promise<void> {
    restartTimer?.();
    restartTimer = null;
    for (const cancel of changedHeld.values()) cancel();
    changedHeld.clear();
    failPending();
    if (!link) {
      await Promise.all(draining);
      return;
    }
    const l = link;
    const gen = generation;
    link = null;
    generation++;
    announceLink(false);
    const drain = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, drainTimeoutMs);
      drainWaiters.set(gen, () => {
        clearTimeout(timer);
        resolve();
      });
      l.post({ type: 'stop' });
    }).then(() => {
      drainWaiters.delete(gen);
      l.kill();
    });
    draining.add(drain);
    try {
      await drain;
    } finally {
      draining.delete(drain);
    }
  }

  return {
    async configure(next) {
      target = next;
      breaker.reset();
      engineGone();
      if (next === null) {
        setStatus({ state: 'off', node: null, pending: 0, mediaBase: null });
        await shutdown();
        return;
      }
      setStatus({ state: 'connecting', node: null, pending: current.pending, mediaBase: null });
      start();
    },

    request(op, correlationId) {
      if (target === null) return Promise.resolve({ ok: false, code: 'E_CHAT_NOT_CONFIGURED' });
      if (!link) return Promise.resolve({ ok: false, code: 'E_CHAT_UNAVAILABLE' });
      const requestId = newId();
      const l = link;
      return new Promise<ChatReply>((resolve) => {
        const timer = setTimeout(() => {
          log.warn('chat.request_timeout', { correlationId, op: op.op, requestTimeoutMs });
          settle(requestId, { ok: false, code: 'E_CHAT_UNAVAILABLE' });
        }, requestTimeoutMs);
        pending.set(requestId, { resolve, timer });
        l.post({ type: 'request', correlationId, requestId, op });
      });
    },

    status: () => view(),

    onStatus: statusEvents.on,
    onChanged: changedEvents.on,
    onUploadProgress: progressEvents.on,
    onReactEvent: reactEvents.on,
    onReactLibraryChanged: reactLibraryEvents.on,
    onNeedDal: needDalEvents.on,

    reconnectNow() {
      link?.post({ type: 'reconnectNow' });
    },

    front() {
      link?.post({ type: 'front' });
    },

    attachPort(port, role, portId, peerId) {
      if (!link) return false;
      link.post(role === 'renderer' ? { type: 'rendererPort', portId, windowId: peerId } : { type: 'dalPort', portId }, [port]);
      return true;
    },

    onLink: linkEvents.on,

    dispose() {
      disposed = true;
      return shutdown();
    },
  };
}
