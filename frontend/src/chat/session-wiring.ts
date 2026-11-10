import type { Logger } from '../platform/logger';
import { createChatClientCore, type ChatClient, type ClientOptions, type ConnState } from './adapters/server/client-core';
import type { Connect } from './adapters/server/socket';
import { createClientIdClock } from './application/client-id';
import { createMessageSubmission, type MessageSubmission } from './application/message-submission';
import { createEngine, type Engine } from './adapters/server/engine';
import { mediaBaseUrl } from './adapters/media/base-url';
import type { MediaClient, MediaClientOptions } from './adapters/media/media-api';
import type { UploadOptions } from './adapters/media/uploader';
import type { FromChat } from './adapters/port/port-protocol';
import { SessionOpenUnavailable } from './application/session';
import type { SessionIdentity, SessionResources } from './application/session-ports';
import { RECENT_REQUESTS } from '../shared/limits';
import { createPersistenceCoordinator, type ChatPersistence } from './application/persistence';
import type { AttachmentSourceRegistry } from './adapters/media/attachment-source-registry';
import type { UploadManager, UploadManagerDeps } from './adapters/media/upload-manager';

/** The only thing the wiring does to a session's source registry; each composition root owns the rest. */
export interface SourceRegistry {
  clear(): void;
}

/** Everything the desktop composition root needs for uploads; the browser passes none (text only). */
export interface AttachmentWiring {
  sources(): AttachmentSourceRegistry;
  /** Per session: the registry and `isCurrent` belong to the session being opened. */
  inspect(sources: AttachmentSourceRegistry, isCurrent: () => boolean): SessionResources['inspectAttachment'];
  createMediaClient(opts: MediaClientOptions): MediaClient;
  /** Injected, not imported: the upload manager reads files, and the browser Worker bundle must stay free of Node modules. */
  createUploads(deps: UploadManagerDeps): UploadManager;
  upload(opts: UploadOptions): Promise<{ mediaId: string }>;
  hash(file: string): Promise<string>;
  statFile(file: string): Promise<{ isFile(): boolean; size: number }>;
}

export interface SessionWiringDeps {
  openStore(sources: SourceRegistry): Promise<ChatPersistence>;
  connect: Connect;
  /** A valid access token for the chat server's HELLO; rejects with a `code` (`session_ended` ends the session). */
  getToken(): Promise<string>;
  /** The account service ended the session (the client stopped for good): the host should sign out. */
  onSignedOut?(): void;
  /** Replaces the TCP client wholesale; the desktop runtime's tests inject theirs here. */
  createClient?(opts: ClientOptions): ChatClient;
  attachments?: AttachmentWiring;
  log: Logger;
  post(message: FromChat): void;
  schedule(fn: () => void, ms: number): () => void;
  now(): number;
}

export interface SessionOpener {
  (identity: SessionIdentity, isCurrent: () => boolean): Promise<SessionResources>;
  /** Share the status de-duplication with the session's own status posts. */
  postOffline(): void;
  postUnavailable(): void;
}

interface Connection {
  state: Exclude<ConnState, 'signedOut'>;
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

type Uploads = Pick<UploadManager, 'kick' | 'abort' | 'stop' | 'failAll' | 'resetAttempts'>;

const NO_UPLOADS: Uploads = { kick: () => undefined, abort: () => undefined, stop: () => undefined, failAll: () => undefined, resetAttempts: () => undefined };

export function createSessionResources(deps: SessionWiringDeps): SessionOpener {
  const makeClient = deps.createClient ?? createChatClientCore;
  const { now, schedule, attachments } = deps;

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
    const media = attachments && { wiring: attachments, sources: attachments.sources() };
    const sources: SourceRegistry = media?.sources ?? { clear: () => undefined };
    let persistence: ChatPersistence;
    try {
      persistence = await deps.openStore(sources);
    } catch (err) {
      sources.clear();
      throw new SessionOpenUnavailable(err);
    }
    const restored = await persistence.load();
    const held = [...restored.outbox.keys(), ...restored.ids.recent.values()].map(Number).filter(Number.isSafeInteger);
    restored.ids.last = Math.max(restored.ids.last, ...held);
    const { ids } = restored;
    const { user, device, servers } = identity;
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
    const uploads: Uploads = media
      ? media.wiring.createUploads({
          user,
          device,
          engine,
          resolveSource: (source) => media.sources.resolve(source),
          log: deps.log,
          isCurrent: () => current !== null && isCurrent(),
          progress: (clientMsgId, done, total) => deps.post({ type: 'uploadProgress', clientMsgId, done, total }),
          makeMedia: media.wiring.createMediaClient,
          upload: media.wiring.upload,
          hash: media.wiring.hash,
          statFile: media.wiring.statFile,
          schedule,
          now,
        })
      : NO_UPLOADS;
    client = makeClient({
      servers,
      getToken: deps.getToken,
      user,
      device,
      engine,
      connect: deps.connect,
      onState: (state, node, mediaUrl) => {
        if (!isCurrent()) return;
        if (state === 'signedOut') { deps.onSignedOut?.(); return; }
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
      mediaAvailable: () => media !== undefined && conn.mediaBase !== null,
      inspectAttachment: media ? media.wiring.inspect(media.sources, isCurrent) : async () => null,
      kickAttachments: () => uploads.kick(conn.mediaBase),
      resetAttachment: (id) => uploads.resetAttempts(id),
      start: () => { lastStatus = ''; postStatus(s); s.client.start(); },
      halt: () => { uploads.stop(); s.client.stop(); },
      reconnect: () => s.client.reconnectNow(),
      flush: () => store.flush(),
      dispose: () => { store.invalidate(); sources.clear(); },
    };
  }

  return Object.assign(openSession, { postOffline, postUnavailable });
}
