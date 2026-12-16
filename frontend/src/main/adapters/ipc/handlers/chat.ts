import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { createDesktopAttachmentActions } from '@main/application/attachment-actions';
import { AttachmentActionError } from '@main/application/attachment-action-ports';
import { createDesktopChatSession } from '@main/application/chat-session';
import { ChatSessionError, type ChatServerAddress } from '@shared/domain/chat-session-domain';
import { MediaError } from '@chat/adapters/media/media-api';
import { reactPartsDir } from '@chat/adapters/media/desktop-react-parts';
import type { AttachOp } from '@chat/adapters/port/port-protocol';
import {
  type chatAttach,
  type chatOpenPort,
  type chatResetData,
  type chatSaveAttachment,
  type chatLogin,
  type chatLogout,
  type chatTryAgain,
  type chatSearchUsers,
  type chatCreateConversation,
  type chatConversationTitles,
  type chatPresence,
  SEARCH_HITS,
  type chatStatus,
  LoginFailure,
  type ChatStatus,
} from '@shared/ipc/channels/chat';
import type { ChatSettings } from '@shared/ipc/channels/settings';
import { IpcError } from '@shared/ipc/errors';
import type { Logger } from '@platform/logger';
import { MAX_UPLOAD_BYTES, mimeForName } from '@shared/media';
import type { ChatHost } from '@main/adapters/chat/chat-host';
import type { DbHost } from '@main/adapters/db/db-host';
import type { KeyStore } from '@main/adapters/db/key-store';
import type { PortBroker } from '@main/adapters/ports/port-broker';
import type { ResolvedMedia } from '@main/adapters/media/media-protocol';
import type { SettingsService } from '@main/adapters/settings/settings-service';
import type { Handler, HandlerContext } from '@platform/router';
import { ClientMsgId } from '@shared/ipc/primitives';
import type { DesktopAuth } from '@main/application/desktop-auth';
import type { DirectoryClient } from '@chat/adapters/directory/directory-client';
import { parseServerField } from '@main/adapters/chat/remote-server';

export interface DialogPrompt {
  title: string;
  message: string;
}

export interface ChatHandlerDeps {
  host: Pick<ChatHost, 'configure' | 'request' | 'status'>;
  db: Pick<DbHost, 'open' | 'state' | 'onState' | 'clearDrafts'>;
  keys: KeyStore;
  log: Logger;
  /** The status a window sees changed without the chat process saying so (a key or database state). */
  changed?(): void;
  settings: Pick<SettingsService, 'view' | 'setChat'>;
  userDataDir: string;
  /** After sign-out: the identity's cached media goes with it (its messages stay, as before). */
  onSignedOut?(chatDir: string): Promise<void>;
  /** Native dialogs and the two file operations, injected so this module needs no fs and no Electron. */
  files: {
    pickFile(prompt: DialogPrompt): Promise<string | null>;
    pickSavePath(defaultName: string, prompt: DialogPrompt): Promise<string | null>;
    stat(file: string): Promise<{ isFile(): boolean; size: number }>;
    copy(from: string, to: string): Promise<void>;
    /** chat.db and its -wal and -shm; a missing file is fine. */
  };
  media: { resolve(mediaId: string): Promise<ResolvedMedia | null> };
  ports: Pick<PortBroker, 'openWindowLink' | 'retargetDal'>;
  newDevice?: () => string;
  /** The account session: sign-in, sign-out, the remembered session at startup, and the worker's access tokens. */
  auth: Pick<DesktopAuth, 'restore' | 'login' | 'logout'>;
  /** The chat servers the worker dials, in failover order. */
  servers: ChatServerAddress[];
  /** The remote server the app uses (null: this Mac's), and how to switch: save the choice and restart on it. */
  server?: { current: string | null; choose(origin: string | null): Promise<void> };
  /** Search, create and list on the account service ("New chat"). */
  directory: DirectoryClient;
}

const SAVE_NAME_MAX_CHARS = 120;
// ZL-M3's ValidFileName counts UTF-8 bytes: 86 Vietnamese or CJK characters already pass 255.
const UPLOAD_NAME_MAX_BYTES = 255;

function cleanFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  // Bidi controls too: "cat\u202Egnp.exe" would show in the dialog as a .png.
  const clean = base.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return clean === '' || clean === '.' || clean === '..' ? 'attachment' : clean;
}

/** Shortens the stem a code point at a time (never splitting a surrogate pair), keeping a short extension. */
function capName(name: string, max: number, measure: (s: string) => number): string {
  if (measure(name) <= max) return name;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : '';
  const stem = Array.from(ext ? name.slice(0, dot) : name);
  while (stem.length > 0 && measure(stem.join('') + ext) > max) stem.pop();
  return stem.join('') + ext;
}

/** A default for the save dialog: the last path segment only, no control or bidi characters, ≤ 120 characters. */
export function saveNameFor(name: string): string {
  return capName(cleanFileName(name), SAVE_NAME_MAX_CHARS, (s) => Array.from(s).length);
}

/** The display name sent with an upload: the same cleaning, cut to what the server accepts. */
export function uploadNameFor(name: string): string {
  return capName(cleanFileName(name), UPLOAD_NAME_MAX_BYTES, (s) => Buffer.byteLength(s, 'utf8'));
}

export function chatDirFor(userDataDir: string, chat: ChatSettings): string {
  return path.join(userDataDir, 'chat', `${chat.user}@${chat.device}`);
}

export function makeChatHandlers(deps: ChatHandlerDeps) {
  const newDevice = deps.newDevice ?? (() => `electron-${randomUUID()}`);
  const current = () => deps.settings.view().settings.chat;

  // The chat process is a separate crash domain: what it says is checked against the same schema the
  // renderer is promised, in production too, before it crosses into the page.
  async function ask<S extends z.ZodType>(op: AttachOp, schema: S, ctx: HandlerContext): Promise<z.output<S>> {
    const reply = await deps.host.request(op, ctx.correlationId);
    if (!reply.ok) {
      switch (reply.code) {
        case 'E_CHAT_NOT_CONFIGURED':
          throw new IpcError('E_CHAT_NOT_CONFIGURED', 'Chat is not set up');
        case 'E_MEDIA_UNAVAILABLE':
          throw new IpcError('E_MEDIA_UNAVAILABLE', 'This chat server does not share files');
        case 'E_ATTACHMENT_UNREADABLE':
          throw new IpcError('E_ATTACHMENT_UNREADABLE', 'The file could not be read');
        default:
          throw new IpcError('E_CHAT_UNAVAILABLE', 'Chat is not responding', true);
      }
    }
    const parsed = schema.safeParse(reply.data);
    if (!parsed.success) throw new IpcError('E_CHAT_UNAVAILABLE', 'Chat answered something unexpected', true);
    return parsed.data;
  }

  const session = createDesktopChatSession({
    storeDir: (target) => chatDirFor(deps.userDataDir, target),
    keys: { load: (dir) => deps.keys.load(dir), reset: (dir) => deps.keys.reset(dir) },
    database: {
      open: (request) => deps.db.open(request ? { file: path.join(request.dir, 'chat.db'), key: request.key as Buffer, user: request.user, device: request.device } : null),
      unavailable: () => deps.db.state() === 'unavailable',
      clearDrafts: () => deps.db.clearDrafts(),
    },
    worker: {
      start: (endpoint) => deps.host.configure({ identity: { ...endpoint, reactUploadDir: path.join(chatDirFor(deps.userDataDir, endpoint), 'react-uploads'), reactPartsDir: reactPartsDir(deps.userDataDir) } }),
      stop: () => deps.host.configure(null),
      status: () => deps.host.status(),
    },
    settings: { current, save: async (target) => { await deps.settings.setChat(target); } },
    retargetDal: () => deps.ports.retargetDal(),
    announce: () => deps.changed?.(),
    signedOut: deps.onSignedOut ? (previous) => deps.onSignedOut!(chatDirFor(deps.userDataDir, previous)) : undefined,
    newDevice,
    servers: deps.servers,
    auth: deps.auth,
    log: deps.log,
  });

  const currentStatus = (): ChatStatus => (deps.server ? { ...session.status(), server: deps.server.current } : session.status());
  const status: Handler<typeof chatStatus> = async () => currentStatus();

  // Only the account service's refusals are answers; anything else (a settings write that failed) is the IPC error it is.
  const login: Handler<typeof chatLogin> = async (req) => {
    if (deps.server && req.server !== undefined) {
      const origin = parseServerField(req.server);
      if (origin === undefined) return { ok: false, code: 'bad_request' };
      // The servers are fixed for the app's lifetime: a new one means a restart, and the sign-in happens there.
      if (origin !== deps.server.current) {
        await deps.server.choose(origin);
        return { ok: false, code: 'unavailable' };
      }
    }
    try {
      await session.login(req.login, req.password);
    } catch (err) {
      const code = LoginFailure.safeParse((err as { code?: unknown } | null)?.code);
      if (!code.success) throw err;
      return { ok: false, code: code.data };
    }
    deps.changed?.();
    return { ok: true };
  };

  const logout: Handler<typeof chatLogout> = async () => {
    const result = await session.logout();
    deps.changed?.();
    return result;
  };

  const tryAgain: Handler<typeof chatTryAgain> = async () => {
    await session.tryAgain();
    return currentStatus();
  };

  // The account service's refusals as the page knows them. An ended session also closes the local one, as when
  // the chat server's token request is refused: the page then shows the login.
  async function viaDirectory<T>(work: () => Promise<T>): Promise<T> {
    if (current() === null) throw new IpcError('E_CHAT_NOT_CONFIGURED', 'Sign in to chat first');
    try {
      return await work();
    } catch (err) {
      switch ((err as { code?: unknown } | null)?.code) {
        case 'session_ended':
          void session.sessionEnded().catch((e: unknown) => deps.log.error('chat.session_end_failed', { err: e }));
          throw new IpcError('E_CHAT_NOT_CONFIGURED', 'Sign in to chat first');
        case 'unknown_member':
          throw new IpcError('E_NOT_FOUND', 'That person is not available');
        case 'bad_request':
          throw new IpcError('E_VALIDATION', 'That conversation cannot be created');
        default:
          throw new IpcError('E_CHAT_UNAVAILABLE', 'The directory is not responding', true);
      }
    }
  }

  const searchUsers: Handler<typeof chatSearchUsers> = (req) => viaDirectory(() => deps.directory.search(req.query, SEARCH_HITS));
  const createConversation: Handler<typeof chatCreateConversation> = (req) =>
    viaDirectory(() => deps.directory.create({ kind: req.kind, ...(req.title !== undefined && { title: req.title }), members: req.members }));
  const conversationTitles: Handler<typeof chatConversationTitles> = async () => ({ items: await viaDirectory(() => deps.directory.list()) });
  const presence: Handler<typeof chatPresence> = async (req) => ({ online: await viaDirectory(() => deps.directory.presence(req.users)) });

  const resume = (): Promise<void> => session.resume();

  const resetData: Handler<typeof chatResetData> = async () => {
    try {
      await session.reset();
    } catch (err) {
      if (err instanceof ChatSessionError) {
        if (err.kind === 'not_configured') throw new IpcError('E_CHAT_NOT_CONFIGURED', 'Chat is not set up');
        throw new IpcError('E_FORBIDDEN', 'Chat data can only be reset when it cannot be opened');
      }
      throw err;
    }
    return currentStatus();
  };

  deps.db.onState((state) => session.databaseState(state === 'open'));

  const attachments = createDesktopAttachmentActions<HandlerContext>({
    configured: () => current() !== null,
    maxBytes: MAX_UPLOAD_BYTES,
    pickSource: (convId) => deps.files.pickFile({ title: 'Send a file', message: `Choose a file to send in conversation ${convId}.` }),
    inspect: async (file) => {
      const st = await deps.files.stat(file).catch(() => null);
      if (!st?.isFile()) return null;
      const name = uploadNameFor(path.basename(file));
      return { name, size: st.size, mime: mimeForName(name) };
    },
    submit: ({ convId, caption, clientMsgId, ts, source, file }, ctx) =>
      ask({ op: 'attach', convId, body: caption, clientMsgId, ts, file: { path: source, name: file.name, size: file.size, mime: file.mime } }, z.object({ clientMsgId: ClientMsgId }), ctx),
    resolveMedia: async (mediaId, ctx) => {
      const media = await deps.media.resolve(mediaId);
      if (!media) return null;
      return {
        name: saveNameFor(media.name),
        export: async (target) => {
          let copying = false;
          try {
            // The copy runs while the cache still holds the file, so an eviction cannot remove it mid-copy.
            await media.cache.withFile({ sha256: media.sha256, size: media.size }, media.fetchRange, async (source) => {
              copying = true;
              await deps.files.copy(source, target);
            });
            return 'saved';
          } catch (err) {
            if (copying) {
              ctx.log.error('chat.save_attachment_failed', { err });
              return 'copy_failed';
            }
            return err instanceof MediaError && err.kind === 'not_found' ? 'not_found' : 'download_failed';
          }
        },
      };
    },
    pickDestination: (name) => deps.files.pickSavePath(name, { title: 'Save attachment', message: `Choose where to save ${name}.` }),
  });

  // The adapter owns the wire: it turns the application's plain failures into the channel's errors.
  async function mapped<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (!(err instanceof AttachmentActionError)) throw err;
      switch (err.kind) {
        case 'not_configured': throw new IpcError('E_CHAT_NOT_CONFIGURED', 'Chat is not set up');
        case 'busy': throw new IpcError('E_BUSY', 'A file dialog is already open');
        case 'unreadable': throw new IpcError('E_ATTACHMENT_UNREADABLE', 'The file could not be read');
        case 'too_large': throw new IpcError('E_ATTACHMENT_TOO_LARGE', 'Files up to 200 MB can be sent');
        case 'not_found': throw new IpcError('E_NOT_FOUND', 'That file is not available');
        case 'copy_failed': throw new IpcError('E_MEDIA_UNAVAILABLE', 'The file could not be saved');
        case 'download_failed': throw new IpcError('E_MEDIA_UNAVAILABLE', 'The file could not be downloaded', true);
      }
    }
  }

  const attach: Handler<typeof chatAttach> = (req, ctx) => mapped(() => attachments.attach(req, ctx));
  const saveAttachment: Handler<typeof chatSaveAttachment> = (req, ctx) => mapped(() => attachments.saveAttachment(req.mediaId, ctx));

  // The router already held the call to the main-window sender rule; the window it names is the one that gets the ports.
  const openPort: Handler<typeof chatOpenPort> = async (_req, ctx) => {
    const id = ctx.senderId;
    const ports = deps.ports;
    if (id === null) return { chat: false, dal: false };
    return { chat: ports.openWindowLink('chatPort', id), dal: ports.openWindowLink('dalPort', id) };
  };

  return { status, login, logout, tryAgain, searchUsers, createConversation, conversationTitles, presence, sessionEnded: () => session.sessionEnded(), openPort, attach, saveAttachment, resetData, resume, currentStatus, dalReady: session.dalReady };
}
