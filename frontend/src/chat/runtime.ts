import * as fsp from 'node:fs/promises';
import type { Logger } from '../platform/logger';
import { createChatClient, type ChatClient, type ClientOptions, type ConnState } from './client';
import { createClientIdClock } from './application/client-id';
import { createMessageSubmission, MessageSubmissionUnavailable, type MessageSubmission } from './application/message-submission';
import { createEngine, type Engine } from './engine';
import { mediaBaseUrl } from './media/base-url';
import { createMediaClient, type MediaClient, type MediaClientOptions } from './media/media-api';
import { hashFile } from './media/read-chunks';
import { uploadFile, type UploadOptions } from './media/uploader';
import { createPortServer } from './port-server';
import { ToChat, type ChatIdentity, type ChatOp, type FromChat } from './port-protocol';
import { ReplyError } from './reply-error';
import { IpcError } from '../shared/ipc/errors';
import { RECENT_REQUESTS } from '../shared/limits';
import { createPersistenceCoordinator, type ChatPersistence, type PersistenceSnapshot } from './application/persistence';
import { createAttachmentSourceRegistry, type AttachmentSourceRegistry } from './attachment-source-registry';
import type { ServedPort } from '../platform/port-router';
import { createPortClient, type PortClient, type PortEnd } from '../shared/ipc/port-client';
import { openChatPersistence } from './dal-store';

import { createUploadManager, type UploadManager } from './upload-manager';

export const STORE_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;

export { MAX_UPLOAD_RETRIES } from './upload-manager';
export type { RendererPort } from './port-server';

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
  user: string;
  device: string;
  store: ReturnType<typeof createPersistenceCoordinator>;
  ids: PersistenceSnapshot['ids'];
  sources: AttachmentSourceRegistry;
  submission: MessageSubmission;
  engine: Engine;
  client: ChatClient;
  conn: Connection;
  uploads: UploadManager;
  /** Set the moment its DAL port is gone or replaced: no request may touch the store from then on. */
  stopping: boolean;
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
  let session: Session | null = null;
  let dal: PortClient | null = null;
  let wanted: ChatIdentity | null = null;
  let cancelStoreRetry: (() => void) | null = null;
  // start/stop/requests are serialised so a request never sees a half-opened store.
  let chain: Promise<void> = Promise.resolve();

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = chain.then(work);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function pending(s: Session): number {
    let n = 0;
    for (const e of s.engine.outbox.values()) if (e.state !== 'failed') n++;
    return n;
  }

  // A status rides along with every change so the pending count stays right; most changes leave it as it was.
  let lastStatus = '';
  function postStatus(s: Session) {
    if (session !== s) return;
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

  function dropStoreRetry() {
    cancelStoreRetry?.();
    cancelStoreRetry = null;
  }

  async function stop() {
    dropStoreRetry();
    if (!session) return;
    const s = session;
    session = null;
    s.uploads.abort();
    s.client.stop();
    try {
      const durable = await s.store.flush();
      if (!durable) deps.log.warn('chat.flush_failed', { reason: 'pending writes are not durable' });
    } catch (err) {
      deps.log.warn('chat.flush_failed', { err });
    } finally {
      s.store.invalidate();
      s.sources.clear();
    }
  }

  async function start(identity: ChatIdentity, attempt = 0) {
    await stop();
    if (!dal) {
      postOffline();
      return;
    }
    const sources = createAttachmentSourceRegistry();
    let persistence: ChatPersistence;
    try {
      persistence = await openStore(dal, sources);
    } catch (err) {
      sources.clear();
      deps.log.error('chat.store_unavailable', { err, attempt });
      const delay = STORE_RETRY_MS[attempt];
      if (delay === undefined) {
        postUnavailable();
        return;
      }
      postOffline();
      cancelStoreRetry = schedule(() => {
        cancelStoreRetry = null;
        if (wanted !== identity || session) return;
        enqueue(() => start(identity, attempt + 1)).catch((e: unknown) => deps.log.error('chat.runtime_failed', { err: e }));
      }, delay);
      return;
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
              if (durable !== false && session === current) deps.post({ type: 'changed', convId });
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
      isCurrent: () => current !== null && session === current,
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
    current = { user, device, store, ids, sources, submission: messageSubmission, engine, client, conn, uploads, stopping: false };
    session = current;
    lastStatus = '';
    postStatus(current);
    client.start();
  }

  async function answer(op: ChatOp, s: Session): Promise<unknown> {
    switch (op.op) {
      case 'send': {
        try {
          return await s.submission.submit({ requestKey: op.requestKey, convId: op.convId, body: op.body });
        } catch (err) {
          if (err instanceof MessageSubmissionUnavailable) throw new ReplyError('E_CHAT_UNAVAILABLE');
          throw err;
        }
      }
      case 'markRead':
        return { readSeq: s.engine.markRead(op.convId) };
      case 'discard':
        return { discarded: s.engine.discard(op.clientMsgId) };
      case 'retry': {
        const att = s.engine.outbox.get(op.clientMsgId)?.attachment;
        // Same rule as attach: an upload queued on a server that shares no files would hold its conversation.
        if (att && !att.mediaId && connected(s.conn) && !s.conn.mediaBase) return { retried: false };
        const retried = s.engine.retry(op.clientMsgId);
        if (retried) {
          s.uploads.resetAttempts(op.clientMsgId);
          s.uploads.kick(s.conn.mediaBase);
        }
        return { retried };
      }
      case 'attach': {
        const known = s.ids.recent.get(op.requestKey);
        if (known !== undefined) {
          try {
            const current = s.engine.outbox.get(known);
            const submitted = await s.submission.submit({ requestKey: op.requestKey, convId: current?.convId ?? op.convId, body: current?.body ?? op.body, ...(current?.attachment && { attachment: current.attachment }) });
            const entry = s.engine.outbox.get(submitted.clientMsgId);
            if (entry?.state === 'uploading' && s.conn.mediaBase) s.uploads.startOne(s.conn.mediaBase, entry);
            return submitted;
          } catch (err) {
            if (err instanceof MessageSubmissionUnavailable) throw new ReplyError('E_CHAT_UNAVAILABLE');
            throw err;
          }
        }
        // Connected and the server offered no usable media URL: queuing would only wait forever.
        if (connected(s.conn) && !s.conn.mediaBase) throw new ReplyError('E_MEDIA_UNAVAILABLE');
        const st = await statFile(op.file.path).catch(() => null);
        if (!st?.isFile() || st.size !== op.file.size) throw new ReplyError('E_ATTACHMENT_UNREADABLE');
        const attachment = { source: s.sources.register(op.file.path), name: op.file.name, size: op.file.size, mime: op.file.mime };
        // Minted only once the file checked out: a refused attach must leave no key that answers with an unsent id.
        // No hash here: this runs on the request chain under main's 2.5 s reply timeout. The upload hashes.
        let submitted: { clientMsgId: string };
        try {
          submitted = await s.submission.submit({ requestKey: op.requestKey, convId: op.convId, body: op.body, attachment });
        } catch (err) {
          if (err instanceof MessageSubmissionUnavailable) throw new ReplyError('E_CHAT_UNAVAILABLE');
          throw err;
        }
        const { clientMsgId } = submitted;
        const entry = s.engine.outbox.get(clientMsgId);
        // A HELLO_OK during the save above may already have started it through kick.
        if (entry?.state === 'uploading' && s.conn.mediaBase) s.uploads.startOne(s.conn.mediaBase, entry);
        return { clientMsgId };
      }
    }
  }

  const ports = createPortServer({
    log: deps.log,
    enqueue,
    answer: (op) => {
      if (!session) {
        if (wanted) throw new IpcError('E_CHAT_UNAVAILABLE', 'Chat is not responding', true);
        return null;
      }
      if (session.stopping) throw new IpcError('E_CHAT_UNAVAILABLE', 'Chat is not responding', true);
      return answer(op, session);
    },
    ...(deps.timeoutSignal && { timeoutSignal: deps.timeoutSignal }),
  });

  async function request(msg: ToChat & { type: 'request' }) {
    const rlog = deps.log.child({ correlationId: msg.correlationId, op: msg.op.op });
    if (!session) {
      deps.post({ type: 'reply', requestId: msg.requestId, ok: false, code: wanted ? 'E_INTERNAL' : 'E_CHAT_NOT_CONFIGURED' });
      return;
    }
    if (session.stopping) {
      deps.post({ type: 'reply', requestId: msg.requestId, ok: false, code: 'E_INTERNAL' });
      return;
    }
    const started = performance.now();
    try {
      const data = await answer(msg.op, session);
      rlog.debug('chat.request', { durationMs: Math.round(performance.now() - started) });
      deps.post({ type: 'reply', requestId: msg.requestId, ok: true, data });
    } catch (err) {
      if (err instanceof ReplyError) {
        rlog.warn('chat.request_refused', { code: err.code });
        deps.post({ type: 'reply', requestId: msg.requestId, ok: false, code: err.code });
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
        if (session) session.stopping = true;
        // Closed before the restart's stop() flushes: a closed client fails every store call at once.
        old?.close();
        client.attach(end);
        dal = client;
        end.onClose(() => {
          if (dal !== client) return;
          dal = null;
          if (session) session.stopping = true;
          client.close();
          enqueue(async () => {
            if (dal !== null) return;
            await stop();
            postOffline();
          }).catch((err: unknown) => deps.log.error('chat.runtime_failed', { err }));
        });
        if (wanted) {
          const identity = wanted;
          enqueue(() => start(identity)).catch((err: unknown) => deps.log.error('chat.runtime_failed', { err }));
        }
        return;
      }
      enqueue(async () => {
        switch (msg.type) {
          case 'start':
            wanted = msg.identity;
            return start(msg.identity);
          case 'stop':
            wanted = null;
            await stop();
            // Main waits for this before killing the process: the outbox and pending appends are flushed.
            deps.post({ type: 'stopped' });
            return;
          case 'reconnectNow':
            session?.client.reconnectNow();
            return;
          case 'request':
            return request(msg);
        }
      }).catch((err: unknown) => deps.log.error('chat.runtime_failed', { err }));
    },
  };
}
