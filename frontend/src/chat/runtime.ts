import * as fsp from 'node:fs/promises';
import type { Logger } from '../platform/logger';
import type { ChatClient, ClientOptions } from './adapters/server/client';
import { nodeConnect } from './adapters/server/node-socket';
import { wsConnect } from './adapters/server/ws-socket';
import { mediaBaseUrl } from './adapters/media/base-url';
import { createMediaClient, type MediaClient, type MediaClientOptions } from './adapters/media/media-api';
import { hashFile } from './adapters/media/read-chunks';
import { uploadFile, type UploadOptions } from './adapters/media/uploader';
import { createPortServer } from './adapters/port/port-server';
import { ToChat, type ChatOp, type FromChat } from './adapters/port/port-protocol';
import { createChatSession, SessionFailure } from './application/session/session';
import { createSessionResources } from './session-wiring';
import { observeFromEnv } from './application/reactions/react-observe';
import { IpcError } from '../shared/ipc/errors';
import type { SessionStore, SessionWiringDeps } from './session-wiring';
import { createAttachmentSourceRegistry, type AttachmentSourceRegistry } from './adapters/media/attachment-source-registry';
import { createUploadManager } from './adapters/media/upload-manager';
import type { ServedPort } from '../platform/port-router';
import { createPortClient, type PortClient, type PortEnd } from '../shared/ipc/port-client';
import { createDesktopReactFiles } from './adapters/media/desktop-react-files';
import { createDesktopReactParts } from './adapters/media/desktop-react-parts';
import { openChatPersistence } from './adapters/storage/dal-store';

export { STORE_RETRY_MS } from './application/session/session';

export { MAX_UPLOAD_RETRIES } from './adapters/media/upload-manager';
export type { RendererPort } from './adapters/port/port-server';

export type DalPortEnd = PortEnd & { onClose(listener: () => void): void };

export interface ChatRuntimeDeps {
  post(message: FromChat): void;
  log: Logger;
  /** CHAT_RELAY_URL: the chat servers through a remote web bridge's /relay WebSocket instead of TCP. */
  relayUrl?: string;
  openStore?(dal: PortClient, sources: AttachmentSourceRegistry): Promise<SessionStore>;
  createClient?(opts: ClientOptions): ChatClient;
  /** Test seam: the getDifference client per connection (default: HELLO_OK.media with the device token). */
  createDifference?: SessionWiringDeps['createDifference'];
  /** Test seam for the harness switch; default: CHAT_OBSERVE=1 / OKR_RUN_ID in this process's environment. */
  observe?: SessionWiringDeps['observe'];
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

export function createChatRuntime(deps: ChatRuntimeDeps): ChatRuntime {
  const statFile = deps.statFile ?? ((file: string) => fsp.stat(file));
  const makeMedia = deps.createMediaClient ?? createMediaClient;
  const upload = deps.upload ?? uploadFile;
  const hash = deps.hashFile ?? hashFile;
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

  // The worker holds no credentials: each token is asked of main and answered by id.
  let tokenId = 0;
  const tokens = new Map<number, { resolve(token: string): void; reject(err: Error): void }>();
  const getToken = () =>
    new Promise<string>((resolve, reject) => {
      const id = ++tokenId;
      tokens.set(id, { resolve, reject });
      deps.post({ type: 'tokenRequest', id });
    });

  const observe = deps.observe ?? observeFromEnv(process.env);
  const wiring = createSessionResources({
    // The desktop always supplies attachments, so the registry it is handed is its own AttachmentSourceRegistry.
    openStore: (sources) => openStore(dal!, sources as AttachmentSourceRegistry),
    connect: deps.relayUrl ? wsConnect(deps.relayUrl) : nodeConnect,
    getToken,
    ...(deps.createClient && { createClient: deps.createClient }),
    ...(deps.createDifference && { createDifference: deps.createDifference }),
    ...(observe && { observe }),
    reactFiles: createDesktopReactFiles({ makeMedia, upload, hash, getToken }),
    reactParts: (identity, observer) => (identity.reactPartsDir ? createDesktopReactParts({ dir: identity.reactPartsDir, log: deps.log, observe: observer }) : null),
    reactUploadsChanged: () => deps.post({ type: 'reactLibraryChanged' }),
    reactsChanged: () => deps.post({ type: 'reactLibraryChanged' }),
    attachments: {
      sources: createAttachmentSourceRegistry,
      inspect: (sources, isCurrent) => async (file) => {
        const path = selectedSources.get(file.source);
        if (!path) return null;
        const stat = await statFile(path).catch(() => null);
        if (!stat?.isFile() || stat.size !== file.size || !isCurrent()) return null;
        return { ...file, source: sources.register(path) };
      },
      createUploads: ({ sources, ...session }) =>
        // The media service checks the same device token the chat connection carries.
        createUploadManager({ ...session, resolveSource: (source) => sources.resolve(source), makeMedia: (opts) => makeMedia({ ...opts, token: getToken }), upload, hash, statFile }),
      mediaBase: mediaBaseUrl,
    },
    log: deps.log,
    post: deps.post,
    schedule,
    now,
  });

  const application = createChatSession({
    open: wiring,
    schedule,
    state: (state) => state === 'offline' ? wiring.postOffline() : wiring.postUnavailable(),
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
      if (msg.type === 'token' || msg.type === 'tokenError') {
        const waiting = tokens.get(msg.id);
        tokens.delete(msg.id);
        if (msg.type === 'token') waiting?.resolve(msg.token);
        else waiting?.reject(Object.assign(new Error(`auth ${msg.code}`), { code: msg.code }));
        return;
      }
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
        case 'front':
          work = application.front();
          break;
        case 'request':
          work = request(msg);
          break;
      }
      void work.catch((err: unknown) => deps.log.error('chat.runtime_failed', { err }));
    },
  };
}
