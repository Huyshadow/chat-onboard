import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { MediaError } from '../../../chat/media/media-api';
import type { AttachOp, ChatIdentity } from '../../../chat/port-protocol';
import {
  type chatAttach,
  type chatOpenPort,
  type chatResetData,
  type chatSaveAttachment,
  type chatConfigure,
  type chatStatus,
  type chatLegacyDraftStatus,
  type ChatStatus,
} from '../../../shared/ipc/channels/chat';
import type { ChatSettings } from '../../../shared/ipc/channels/settings';
import { IpcError } from '../../../shared/ipc/errors';
import type { Logger } from '../../../platform/logger';
import { MAX_UPLOAD_BYTES, mimeForName } from '../../../shared/media';
import type { ChatHost, HostStatus } from '../../chat/chat-host';
import { realScheduler, type Scheduler } from '../../../platform/scheduler';
import type { MigrationHost } from '../../migration/migration-host';
import type { DbHost } from '../../db/db-host';
import type { KeyLoad, KeyStore } from '../../db/key-store';
import type { PortBroker } from '../../ports/port-broker';
import type { ResolvedMedia } from '../../media/media-protocol';
import type { SettingsService } from '../../settings/settings-service';
import type { Handler, HandlerContext } from '../../../platform/router';
import { ClientMsgId } from '../../../shared/ipc/primitives';

export interface DialogPrompt {
  title: string;
  message: string;
}

export interface ChatHandlerDeps {
  host: Pick<ChatHost, 'configure' | 'request' | 'status'>;
  db: Pick<DbHost, 'open' | 'state' | 'onState' | 'hasData' | 'clearDrafts'>;
  keys: KeyStore;
  log: Logger;
  /** The status a window sees changed without the chat process saying so (a key or database state). */
  changed?(): void;
  settings: Pick<SettingsService, 'view' | 'setChat' | 'suppressLegacyDraftImport'>;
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
  migration: Pick<MigrationHost, 'run' | 'arm' | 'stop' | 'progress' | 'onProgress'>;
  hasLegacy(dir: string): Promise<boolean>;
  archiveLegacy(dir: string): Promise<void>;
  schedule?: Scheduler;
  newDevice?: () => string;
}

export type KeyState = 'keystore_unavailable' | 'key_lost';

export function toChatStatus(host: HostStatus, chat: ChatSettings | null, blocked: ChatStatus['state'] | null, migration: ChatStatus['migration'] = null): ChatStatus {
  return { state: blocked ?? host.state, node: host.node, user: chat?.user ?? null, server: chat?.server ?? null, pending: host.pending, migration };
}

const PROGRESS_THROTTLE_MS = 250;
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

/** The contract only lets through loopback names; the socket always dials an address, never a name. */
export function identityFor(chat: ChatSettings): ChatIdentity {
  const match = /^(.+):(\d+)$/.exec(chat.server)!;
  const host = match[1]!.toLowerCase() === '[::1]' ? '::1' : '127.0.0.1';
  return { user: chat.user, device: chat.device, host, port: Number(match[2]) };
}

function sameServer(a: string, b: string): boolean {
  const [x, y] = [identityFor({ user: '', device: '', server: a }), identityFor({ user: '', device: '', server: b })];
  return x.host === y.host && x.port === y.port;
}

export function chatDirFor(userDataDir: string, chat: ChatSettings): string {
  return path.join(userDataDir, 'chat', `${chat.user}@${chat.device}`);
}

export function makeChatHandlers(deps: ChatHandlerDeps) {
  const newDevice = deps.newDevice ?? (() => `deskflow-${randomBytes(4).toString('hex')}`);
  const schedule = deps.schedule ?? realScheduler;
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

  let storageWarning: ChatStatus['storageWarning'];
  let keyState: KeyState | null = null;
  let dbFailure: 'E_DB_OPEN_FAILED' | 'E_DB_NEWER' | null = null;
  let started = false;
  let migrating = false;
  let migrationFailed = false;
  let leaving = 0;
  const announce = () => deps.changed?.();

  // A database that is unavailable is read from the host, not remembered: it restarts and re-opens by itself.
  function currentStatus(): ChatStatus {
    const chat = current();
    const dbDown = chat !== null && deps.db.state() === 'unavailable';
    const dbState = dbFailure === 'E_DB_NEWER' ? 'db_newer' : dbFailure === 'E_DB_OPEN_FAILED' ? 'db_failed' : 'unavailable';
    const migration = migrating ? (deps.migration.progress() ?? { done: 0, total: 0 }) : null;
    const migrationState = migrating ? 'migrating' : migrationFailed ? 'migration_failed' : null;
    return { ...toChatStatus(deps.host.status(), chat, keyState ?? migrationState ?? (dbDown ? dbState : null), migration), ...(storageWarning && { storageWarning }) };
  }

  const status: Handler<typeof chatStatus> = async () => currentStatus();
  const legacyDraftStatus: Handler<typeof chatLegacyDraftStatus> = async () => {
    const chat = current();
    const identity = chat ? `${chat.user}@${chat.server}` : null;
    return { identity, allowed: identity !== null && !deps.settings.view().settings.legacyDraftSuppressed.includes(identity) };
  };

  async function startChat(chat: ChatSettings): Promise<void> {
    await deps.host.configure({ identity: identityFor(chat) });
    started = true;
  }

  async function stopChat(): Promise<void> {
    started = false;
    await deps.host.configure(null);
  }

  // Progress arrives per batch; a window repaints at most four times a second for it.
  async function migrate(dir: string): Promise<Awaited<ReturnType<MigrationHost['run']>>> {
    let cooling = false;
    let dirty = false;
    let cancel: () => void = () => {};
    const cool = () => {
      cooling = true;
      cancel = schedule(() => {
        cooling = false;
        if (!dirty) return;
        dirty = false;
        announce();
        cool();
      }, PROGRESS_THROTTLE_MS);
    };
    const off = deps.migration.onProgress(() => {
      if (cooling) {
        dirty = true;
        return;
      }
      announce();
      cool();
    });
    try {
      return await deps.migration.run(dir);
    } finally {
      off();
      cancel();
    }
  }

  async function signIn(chat: ChatSettings): Promise<void> {
    deps.migration.arm();
    if (started) await stopChat();
    dbFailure = null;
    migrationFailed = false;
    const dir = chatDirFor(deps.userDataDir, chat);
    let loaded: KeyLoad;
    try {
      loaded = await deps.keys.load(dir);
    } catch (err) {
      deps.log.error('db.key_load_failed', { code: (err as NodeJS.ErrnoException).code ?? 'unknown' });
      keyState = 'keystore_unavailable';
      await deps.db.open(null);
      announce();
      return;
    }
    if (loaded.status !== 'ok') {
      keyState = loaded.status === 'lost' ? 'key_lost' : 'keystore_unavailable';
      await deps.db.open(null);
      announce();
      return;
    }
    keyState = null;
    const opened = await deps.db.open({ file: path.join(dir, 'chat.db'), key: loaded.key, user: chat.user,
      allowLegacyDraftImport: !deps.settings.view().settings.legacyDraftSuppressed.includes(`${chat.user}@${chat.server}`) });
    if (!opened.ok) {
      deps.log.warn('db.open_failed', { code: opened.code ?? 'unknown' });
      if (opened.code === 'E_DB_KEY') keyState = 'key_lost';
      else dbFailure = opened.code === 'E_DB_NEWER' ? 'E_DB_NEWER' : 'E_DB_OPEN_FAILED';
      announce();
      return;
    }
    await proceed(chat, dir);
    if (started) storageWarning = undefined;
  }

  async function archive(dir: string): Promise<void> {
    try {
      await deps.archiveLegacy(dir);
    } catch (err) {
      deps.log.warn('chat.archive_failed', { err });
    }
  }

  async function proceed(chat: ChatSettings, dir: string): Promise<void> {
    if (chat.migrateFullyDone === true) {
      if (await deps.hasLegacy(dir)) await archive(dir);
      await startChat(chat);
      return;
    }
    const migrated: ChatSettings = { ...chat, migrateFullyDone: true };
    if (!(await deps.hasLegacy(dir))) {
      await deps.settings.setChat(migrated);
      await startChat(migrated);
      return;
    }
    if (deps.db.hasData()) {
      deps.log.warn('chat.migration_skipped_db_has_data');
      await deps.settings.setChat(migrated);
      await archive(dir);
      await startChat(migrated);
      return;
    }
    migrating = true;
    announce();
    let outcome: Awaited<ReturnType<MigrationHost['run']>>;
    try {
      outcome = await migrate(dir);
    } finally {
      migrating = false;
    }
    if (outcome.ok) {
      await deps.settings.setChat(migrated);
      await archive(dir);
      deps.ports.retargetDal();
      await startChat(migrated);
    } else if (outcome.reason === 'breaker') {
      deps.log.error('chat.migration_failed');
      migrationFailed = true;
    }
    announce();
  }

  // Sign-out drains the worker for up to 2 s; a sign-in submitted in that window must not start beside it.
  let configureTail: Promise<unknown> = Promise.resolve();
  function serial<T>(work: () => Promise<T>): Promise<T> {
    const run = configureTail.then(work);
    configureTail = run.catch(() => undefined);
    return run;
  }

  // A running migration holds the queue until it settles; stopping it first is what lets this call in, and
  // the stop is latched, so a run that has not begun yet (key, database, legacy check) is stopped as well.
  const configure: Handler<typeof chatConfigure> = async (req) => {
    leaving++;
    try {
      await deps.migration.stop();
      return await serial(() => configureNow(req));
    } finally {
      leaving--;
    }
  };

  const configureNow = async (req: z.output<typeof chatConfigure.request>): Promise<ChatStatus> => {
    if (req === null) {
      const previous = current();
      let cleanup = { cleared: true };
      if (previous) {
        await deps.settings.suppressLegacyDraftImport(`${previous.user}@${previous.server}`);
        cleanup = await deps.db.clearDrafts();
      }
      await stopChat();
      await deps.db.open(null);
      keyState = null;
      migrationFailed = false;
      await deps.settings.setChat(null);
      if (previous) await deps.onSignedOut?.(chatDirFor(deps.userDataDir, previous));
      storageWarning = cleanup.cleared ? undefined : 'draft_cleanup_incomplete';
      return currentStatus();
    }
    const previous = current();
    // The device id names the local store, so it is kept only for the same user on the same server: a store
    // carries the outbox and cursors of the server that issued them.
    const kept = previous !== null && previous.user === req.user && sameServer(previous.server, req.server);
    const device = kept ? previous.device : newDevice();
    const chat: ChatSettings = { user: req.user, server: req.server, device };
    if (kept && previous.migrateFullyDone !== undefined) chat.migrateFullyDone = previous.migrateFullyDone;
    await deps.settings.setChat(chat);
    await signIn(chat);
    return currentStatus();
  };

  const resume = (): Promise<void> =>
    serial(async () => {
      const chat = current();
      if (chat) await signIn(chat);
    });

  const resetData: Handler<typeof chatResetData> = async () => {
    if (migrating) throw new IpcError('E_FORBIDDEN', 'Chat data cannot be reset while it is being moved');
    return serial(async () => {
      const chat = current();
      if (!chat) throw new IpcError('E_CHAT_NOT_CONFIGURED', 'Chat is not set up');
      if (keyState !== 'key_lost' && dbFailure !== 'E_DB_OPEN_FAILED') throw new IpcError('E_FORBIDDEN', 'Chat data can only be reset when it cannot be opened');
      const dir = chatDirFor(deps.userDataDir, chat);
      await stopChat();
      await deps.db.open(null);
      await deps.keys.reset(dir);
      keyState = null;
      dbFailure = null;
      await signIn(chat);
      return currentStatus();
    });
  };

  deps.db.onState((state) => {
    announce();
    if (state !== 'open') return;
    dbFailure = null;
    void serial(async () => {
      const chat = current();
      if (chat && !started && keyState === null && !migrating && !migrationFailed && leaving === 0) await proceed(chat, chatDirFor(deps.userDataDir, chat));
    }).catch((err: unknown) => deps.log.error('chat.resume_failed', { err }));
  });

  // A page can ask for a dialog without any user action; one at a time keeps it from stacking them.
  let dialogOpen = false;
  async function withDialog<T>(open: () => Promise<T>): Promise<T> {
    if (dialogOpen) throw new IpcError('E_BUSY', 'A file dialog is already open');
    dialogOpen = true;
    try {
      return await open();
    } finally {
      dialogOpen = false;
    }
  }

  const attach: Handler<typeof chatAttach> = async (req, ctx) => {
    if (!current()) throw new IpcError('E_CHAT_NOT_CONFIGURED', 'Chat is not set up');
    const files = deps.files;
    const file = await withDialog(() => files.pickFile({ title: 'Send a file', message: `Choose a file to send in conversation ${req.convId}.` }));
    if (!file) return { clientMsgId: null, queued: false };
    const st = await files.stat(file).catch(() => null);
    if (!st?.isFile() || st.size < 1) throw new IpcError('E_ATTACHMENT_UNREADABLE', 'The file could not be read');
    if (st.size > MAX_UPLOAD_BYTES) throw new IpcError('E_ATTACHMENT_TOO_LARGE', 'Files up to 200 MB can be sent');
    const name = uploadNameFor(path.basename(file));
    const { clientMsgId } = await ask(
      { op: 'attach', convId: req.convId, body: req.caption ?? '', requestKey: req.requestKey, file: { path: file, name, size: st.size, mime: mimeForName(name) } },
      z.object({ clientMsgId: ClientMsgId }),
      ctx,
    );
    return { clientMsgId, queued: true };
  };

  const saveAttachment: Handler<typeof chatSaveAttachment> = async (req, ctx) => {
    const media = await deps.media.resolve(req.mediaId);
    if (!media) throw new IpcError('E_NOT_FOUND', 'That file is not available');
    const name = saveNameFor(media.name);
    const files = deps.files;
    const target = await withDialog(() => files.pickSavePath(name, { title: 'Save attachment', message: `Choose where to save ${name}.` }));
    if (!target) return { saved: false };
    let copying = false;
    try {
      // The copy runs while the cache still holds the file, so an eviction cannot remove it mid-copy.
      await media.cache.withFile({ sha256: media.sha256, size: media.size }, media.fetchRange, async (source) => {
        copying = true;
        await files.copy(source, target);
      });
    } catch (err) {
      if (copying) {
        ctx.log.error('chat.save_attachment_failed', { err });
        throw new IpcError('E_MEDIA_UNAVAILABLE', 'The file could not be saved');
      }
      if (err instanceof MediaError && err.kind === 'not_found') throw new IpcError('E_NOT_FOUND', 'That file is not available');
      throw new IpcError('E_MEDIA_UNAVAILABLE', 'The file could not be downloaded', true);
    }
    return { saved: true };
  };

  // The router already held the call to the main-window sender rule; the window it names is the one that gets the ports.
  const openPort: Handler<typeof chatOpenPort> = async (_req, ctx) => {
    const id = ctx.senderId;
    const ports = deps.ports;
    if (id === null) return { chat: false, dal: false };
    return { chat: ports.openWindowLink('chatPort', id), dal: ports.openWindowLink('dalPort', id) };
  };

  return { status, legacyDraftStatus, configure, openPort, attach, saveAttachment, resetData, resume, currentStatus };
}
