import * as fsp from 'node:fs/promises';
import type { Logger } from '../platform/logger';
import { createChatClient, type ChatClient, type ClientOptions, type ConnState } from './adapters/server/client';
import { createClientIdClock } from './application/client-id';
import { createMessageSubmission, type MessageSubmission } from './application/message-submission';
import { createEngine, type Engine } from './adapters/server/engine';
import { mediaBaseUrl } from './adapters/media/base-url';
import { createMediaClient, type MediaClient, type MediaClientOptions } from './adapters/media/media-api';
import { hashFile } from './adapters/media/read-chunks';
import { uploadFile, type UploadOptions } from './adapters/media/uploader';
import { createPortServer } from './adapters/port/port-server';
import { ToChat, type ChatOp, type FromChat } from './adapters/port/port-protocol';
import { createChatSession, SessionFailure, SessionOpenUnavailable } from './application/session';
import type { SessionIdentity, SessionResources } from './application/session-ports';
import { IpcError } from '../shared/ipc/errors';
import { RECENT_REQUESTS } from '../shared/limits';
import { createPersistenceCoordinator, type ChatPersistence } from './application/persistence';
import { createAttachmentSourceRegistry, type AttachmentSourceRegistry } from './adapters/media/attachment-source-registry';
import type { ServedPort } from '../platform/port-router';
import { createPortClient, type PortClient, type PortEnd } from '../shared/ipc/port-client';
import { openChatPersistence } from './adapters/storage/dal-store';

import { createUploadManager } from './adapters/media/upload-manager';

export { STORE_RETRY_MS } from './application/session';

export { MAX_UPLOAD_RETRIES } from './adapters/media/upload-manager';
export type { RendererPort } from './adapters/port/port-server';

export type DalPortEnd = PortEnd & { onClose(listener: () => void): void };

export interface ChatRuntimeDeps {
  post(message: FromChat): void;
  log: Logger;
  openStore?(dal: PortClient, sources: AttachmentSourceRegistry): Promise<ChatPersistence>;
  createClient?(opts: ClientOptions): ChatClient;
  createMediaClient?(opts: MediaClientOptions): MediaClient;
  upload?(opts: UploadOptions): Promise<{ mediaId: string }>;
  hashFile?(file: string): Promise<string>;
  statFile?(file: string): Promise<{ isFile(): boolean; size: number }>;
  schedule?(fn: () => void, ms: number): () => void;
  now?(): number;
  timeoutSignal?(ms: number): AbortSignal;
}

export interface ChatRuntime {
  /** ports: what came with the message; rendererPort takes a ServedPort, dalPort a DalPortEnd. */
  handle(raw: unknown, ports?: readonly (ServedPort | DalPortEnd)[]): void;
}

interface Connection {
  state: ConnState;
  node: string | null;
  /** Validated media base URL from the current HELLO_OK; null while offline or when the server's was refused. */
  mediaBase: string | null;
}

interface Session {
  engine: Engine;
  client: ChatClient;
  conn: Connection;
  isCurrent(): boolean;
}

export function createChatRuntime(deps: ChatRuntimeDeps): ChatRuntime {
  const makeClient = deps.createClient ?? createChatClient;
  const statFile = deps.statFile ?? ((file: string) => fsp.stat(file));
  const now = deps.now ?? Date.now;
  const schedule =
    deps.schedule ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    });
  const openStore = deps.openStore ?? ((dal: PortClient, sources: AttachmentSourceRegistry) => openChatPersistence(dal, deps.log, sources));
  let dal: PortClient | null = null;
  const selectedSources = new Map<string, string>();

  function pending(s: Session): number {
    let n = 0;
    for (const e of s.engine.outbox.values()) if (e.state !== 'failed') n++;
    return n;
  }

  // A status rides along with every change so the pending count stays right; most changes leave it as it was.
  let lastStatus = '';
  function postStatus(s: Session) {
    if (!s.isCurrent()) return;
    const status = { type: 'status', state: s.conn.state, node: s.conn.node, pending: pending(s), mediaBase: s.conn.mediaBase } as const;
    const key = `${status.state}|${status.node}|${status.pending}|${status.mediaBase}`;
    if (key === lastStatus) return;
    lastStatus = key;
    deps.post(status);
  }

  const connected = (conn: Connection) => conn.state !== 'offline' && conn.state !== 'connecting';

  function postOffline() {
    lastStatus = '';
    deps.post({ type: 'status', state: 'offline', node: null, pending: 0, mediaBase: null });
  }

  function postUnavailable() {
    lastStatus = '';
    deps.post({ type: 'status', state: 'unavailable', node: null, pending: 0, mediaBase: null });
  }

  async function openSession(identity: SessionIdentity, isCurrent: () => boolean): Promise<SessionResources> {
    const sources = createAttachmentSourceRegistry();
    let persistence: ChatPersistence;
    try {
      persistence = await openStore(dal!, sources);
    } catch (err) {
      sources.clear();
      throw new SessionOpenUnavailable(err);
    }
    const restored = await persistence.load();
    const held = [...restored.outbox.keys(), ...restored.ids.recent.values()].map(Number).filter(Number.isSafeInteger);
    restored.ids.last = Math.max(restored.ids.last, ...held);
    const { ids } = restored;
    const { user, device, host, port } = identity;
    const conn: Connection = { state: 'offline', node: null, mediaBase: null };
    const clock = createClientIdClock({ now, last: ids.last });
    let current: Session | null = null;
    let client: ChatClient | null = null;
    let applicationEngine: Engine | null = null;
    let submission: MessageSubmission | null = null;
    const store = createPersistenceCoordinator({ persistence, initial: restored,
      capture: () => ({ convs: applicationEngine?.convs ?? restored.convs, outbox: applicationEngine?.outbox ?? restored.outbox, ids }),
      recover: (convId, cursor) => applicationEngine?.recoverCursor(convId, cursor),
    });
    const saveApplicationState = (hash?: { clientMsgId: string; sha256: string }) => store.saveState(hash);
    const engine = createEngine(
      {
        user,
        isCurrent,
        send: (type, payload) => client?.send(type, payload),
        persistMessage: (m) => store.appendMessage(m),
        persistState: saveApplicationState,
        observeServerTs: (ts) => submission?.observeServerTs(ts),
        stage: (entry, stage, fields) => deps.log.info('chat.send_stage', { clientMsgId: entry.clientMsgId, stage, ...fields }),
        skipped: (convId, fromSeq, toSeq) => deps.log.warn('chat.log_hole_skipped', { convId, fromSeq, toSeq }),
        changed: (convId) => {
          // Only once what it reports is written: the window re-reads the DB when it hears this.
          void store
            .flush()
            .then((durable) => {
              if (durable !== false && isCurrent()) deps.post({ type: 'changed', convId });
            })
            .catch(() => undefined);
          if (current) postStatus(current);
        },
        phase: (phase) => {
          conn.state = phase;
          if (current) postStatus(current);
        },
      },
      { convs: restored.convs, outbox: restored.outbox },
    );
    applicationEngine = engine;
    const messageSubmission = createMessageSubmission({
      clock,
      ids,
      recentLimit: RECENT_REQUESTS,
      queue: (entry) => engine.queueSend(entry),
    });
    submission = messageSubmission;
    const uploads = createUploadManager({
      user,
      device,
      engine,
      resolveSource: (source) => sources.resolve(source),
      log: deps.log,
      isCurrent: () => current !== null && isCurrent(),
      progress: (clientMsgId, done, total) => deps.post({ type: 'uploadProgress', clientMsgId, done, total }),
      makeMedia: deps.createMediaClient ?? createMediaClient,
      upload: deps.upload ?? uploadFile,
      hash: deps.hashFile ?? hashFile,
      statFile,
      schedule,
      now,
    });
    client = makeClient({
      host,
      port,
      user,
      device,
      engine,
      onState: (state, node, mediaUrl) => {
        if (!isCurrent()) return;
        // 'syncing' and 'online' come from the engine's phase; the client only knows the socket.
        if (state !== 'offline' && state !== 'connecting' && state !== 'syncing') return;
        conn.state = state;
        conn.node = state === 'syncing' ? node : null;
        conn.mediaBase = state === 'syncing' ? mediaBaseUrl(mediaUrl) : null;
        if (mediaUrl !== undefined && conn.mediaBase === null) deps.log.warn('chat.media_base_refused', { media: mediaUrl.slice(0, 256) });
        if (state === 'syncing' && conn.mediaBase) uploads.kick(conn.mediaBase);
        else if (state === 'syncing') uploads.failAll();
        else uploads.abort();
        if (current) postStatus(current);
      },
      onProtocolError: (reason) => deps.log.warn('chat.protocol_error', { reason }),
    });
    current = { engine, client, conn, isCurrent };
    const s = current;
    return {
      engine,
      submission: messageSubmission,
      knownRequest: (key) => ids.recent.get(key),
      connected: () => connected(conn),
      mediaAvailable: () => conn.mediaBase !== null,
      inspectAttachment: async (file) => {
        const path = selectedSources.get(file.source);
        if (!path) return null;
        const stat = await statFile(path).catch(() => null);
        if (!stat?.isFile() || stat.size !== file.size || !isCurrent()) return null;
        return { ...file, source: sources.register(path) };
      },
      kickAttachments: () => uploads.kick(conn.mediaBase),
      resetAttachment: (id) => uploads.resetAttempts(id),
      start: () => { lastStatus = ''; postStatus(s); s.client.start(); },
      halt: () => { uploads.stop(); s.client.stop(); },
      reconnect: () => s.client.reconnectNow(),
      flush: () => store.flush(),
      dispose: () => { store.invalidate(); sources.clear(); },
    };
  }

  const application = createChatSession({
    open: openSession,
    schedule,
    state: (state) => state === 'offline' ? postOffline() : postUnavailable(),
    failed: (event, err, attempt) => {
      if (event === 'openFailed') deps.log.error('chat.store_unavailable', { err, attempt });
      else if (event === 'flushFailed') deps.log.warn('chat.flush_failed', err === undefined ? { reason: 'pending writes are not durable' } : { err });
      else deps.log.error('chat.runtime_failed', { err });
    },
  });

  async function answer(op: ChatOp, signal?: AbortSignal) {
    if (op.op !== 'attach') return application.execute(op, signal);
    // Selected paths remain in the adapter; the queued use case sees only an opaque token.
    const source = crypto.randomUUID();
    selectedSources.set(source, op.file.path);
    try {
      const { path: _path, ...file } = op.file;
      return await application.execute({ ...op, file: { ...file, source } }, signal);
    } finally {
      selectedSources.delete(source);
    }
  }

  const ports = createPortServer({
    log: deps.log,
    answer: async (op, signal) => {
      try {
        return await answer(op, signal);
      } catch (err) {
        if (err instanceof SessionFailure) {
          if (err.reason === 'notConfigured') throw new IpcError('E_CHAT_NOT_CONFIGURED', 'Chat is not set up');
          throw new IpcError('E_CHAT_UNAVAILABLE', 'Chat is not responding', true);
        }
        throw err;
      }
    },
    ...(deps.timeoutSignal && { timeoutSignal: deps.timeoutSignal }),
  });

  async function request(msg: ToChat & { type: 'request' }) {
    const rlog = deps.log.child({ correlationId: msg.correlationId, op: msg.op.op });
    const started = performance.now();
    try {
      const data = await answer(msg.op);
      rlog.debug('chat.request', { durationMs: Math.round(performance.now() - started) });
      deps.post({ type: 'reply', requestId: msg.requestId, ok: true, data });
    } catch (err) {
      if (err instanceof SessionFailure) {
        const code = err.reason === 'notConfigured' ? 'E_CHAT_NOT_CONFIGURED'
          : err.reason === 'mediaUnavailable' ? 'E_MEDIA_UNAVAILABLE'
          : err.reason === 'attachmentUnreadable' ? 'E_ATTACHMENT_UNREADABLE'
          : err.admission ? 'E_INTERNAL' : 'E_CHAT_UNAVAILABLE';
        rlog.warn('chat.request_refused', { code });
        deps.post({ type: 'reply', requestId: msg.requestId, ok: false, code });
        return;
      }
      rlog.error('chat.request_failed', { err });
      deps.post({ type: 'reply', requestId: msg.requestId, ok: false, code: 'E_INTERNAL' });
    }
  }

  return {
    handle(raw, rendererPorts) {
      const parsed = ToChat.safeParse(raw);
      if (!parsed.success) {
        deps.log.warn('chat.bad_message');
        return;
      }
      const msg = parsed.data;
      if (msg.type === 'rendererPort') {
        const port = rendererPorts?.[0];
        if (port && 'post' in port) ports.attach(port, msg.portId, msg.windowId);
        else deps.log.warn('chat.port_missing');
        return;
      }
      if (msg.type === 'dalPort') {
        const end = rendererPorts?.[0];
        if (!end || !('postMessage' in end)) {
          deps.log.warn('chat.port_missing');
          return;
        }
        const client = createPortClient({ requestPort: async () => (deps.post({ type: 'needDal' }), true), unavailable: { code: 'E_DB_UNAVAILABLE', message: 'Database is not responding' }, schedule });
        const old = dal;
        // Closed before the restart's stop() flushes: a closed client fails every store call at once.
        old?.close();
        client.attach(end);
        dal = client;
        end.onClose(() => {
          if (dal !== client) return;
          dal = null;
          client.close();
          void application.storeChanged(false).catch((err: unknown) => deps.log.error('chat.runtime_failed', { err }));
        });
        void application.storeChanged(true).catch((err: unknown) => deps.log.error('chat.runtime_failed', { err }));
        return;
      }
      let work: Promise<unknown>;
      switch (msg.type) {
        case 'start':
          work = application.start(msg.identity);
          break;
        case 'stop':
          // Main waits until writes drain and outcomes apply before killing this process.
          work = application.stop().then(() => deps.post({ type: 'stopped' }));
          break;
        case 'reconnectNow':
          work = application.reconnect();
          break;
        case 'request':
          work = request(msg);
          break;
      }
      void work.catch((err: unknown) => deps.log.error('chat.runtime_failed', { err }));
    },
  };
}
