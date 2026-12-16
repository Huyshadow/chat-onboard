import { execFile } from 'node:child_process';
import { copyFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { app, type BrowserWindow, MessageChannelMain, powerMonitor, protocol, safeStorage, webContents } from 'electron';
import { chatAttach, chatConversationTitles, chatPresence, chatReactPartText, chatCreateConversation, chatLogin, chatLogout, chatOpenPort, chatSearchUsers, chatTryAgain, chatResetData, chatSaveAttachment, chatStatus } from '@shared/ipc/channels/chat';
import { chatChanged, chatReactEvent, chatReactLibraryChanged, chatStatusChanged, chatUploadProgress } from '@shared/ipc/events';
import type { Logger } from '@platform/logger';
import { createAuthClient } from '@chat/adapters/auth/auth-client';
import { createDirectoryClient } from '@chat/adapters/directory/directory-client';
import type { ChatServerAddress } from '@shared/domain/chat-session-domain';
import { createTokenKeeper } from '@chat/application/session/token-keeper';
import { createDesktopAuth, type DesktopAuth } from '../application/desktop-auth';
import { codeOf } from '../application/desktop-auth-ports';
import { createRefreshStore } from '../adapters/auth/refresh-store';
import { createChatHost } from '../adapters/chat/chat-host';
import { createChatMedia } from '../adapters/chat/chat-media';
import { createDbHost } from '../adapters/db/db-host';
import { createKeyStore } from '../adapters/db/key-store';
import { spawnDbWorker } from '../adapters/db/spawn-db';
import { createPortBroker } from '../adapters/ports/port-broker';
import { spawnChatWorker } from '../adapters/chat/spawn-chat';
import { chatDirFor, makeChatHandlers, type ChatHandlerDeps } from '../adapters/ipc/handlers/chat';
import { makeReactPartTextHandler } from '../adapters/ipc/handlers/react-parts';
import { readReactPart, reactPartsDir } from '@chat/adapters/media/desktop-react-parts';
import { registerMediaProtocol } from '../adapters/media/media-protocol';
import { markAsDownloaded } from '../adapters/security/quarantine';
import type { SettingsService } from '../adapters/settings/settings-service';
import type { Dialogs } from '../adapters/shell/dialogs';
import type { WindowTracker } from '../adapters/windows/window-tracker';
import type { Broadcast } from './ipc';

export interface ChatDeps {
  log: Logger;
  settings: SettingsService;
  broadcast: Broadcast;
  windows: WindowTracker<BrowserWindow>;
  dialogs: Pick<Dialogs<BrowserWindow>, 'pickFile' | 'pickSavePath'>;
  buildDir: string;
  /** Where the chat servers are (CHAT_SERVER) and the account service (CHAT_AUTH_URL): the app's, never the user's. */
  servers: ChatServerAddress[];
  authUrl: string;
  /** The remote server choice (adapters/chat/remote-server.ts); unset in the tests. */
  server?: ChatHandlerDeps['server'];
  /** Replaces the account session; the tests inject theirs. */
  auth?: DesktopAuth;
}

// copyFile, never shell.openPath: the user gets the bytes where they chose, and nothing is launched.
async function copyAsDownload(from: string, to: string, log: Logger): Promise<void> {
  await copyFile(from, to);
  // Like Chromium, a volume that cannot hold the tag (FAT/exFAT on Windows) still gets the file.
  try {
    await markAsDownloaded(to, {
      platform: process.platform,
      appName: app.getName(),
      setXattr: async (file, name, value) => void (await promisify(execFile)('/usr/bin/xattr', ['-w', name, value, file])),
      writeFile: (file, data) => writeFile(file, data),
    });
  } catch (err) {
    log.warn('chat.save_quarantine_failed', { err });
  }
}

export function composeChat({ log, settings, broadcast, windows, dialogs, buildDir, servers, authUrl, server, auth: injected }: ChatDeps) {
  const userDataDir = app.getPath('userData');
  const auth =
    injected ??
    createDesktopAuth({
      auth: createAuthClient({ baseUrl: authUrl }),
      store: createRefreshStore({ safeStorage, file: path.join(userDataDir, 'auth-session.bin') }),
      createKeeper: createTokenKeeper,
    });
  // The worker holds no credentials. An account session the server has ended also ends the local one: the
  // worker's own sign-out is only its answer to this error, main closes the store and shows the login.
  const getToken = async (): Promise<string> => {
    try {
      return await auth.getToken();
    } catch (err) {
      if (codeOf(err) === 'session_ended') void chat.sessionEnded().catch((e: unknown) => log.error('chat.session_end_failed', { err: e }));
      throw err;
    }
  };
  const host = createChatHost({ spawn: () => spawnChatWorker(path.join(buildDir, 'chat-worker.cjs'), log, app.isPackaged), log, getToken });
  const db = createDbHost({ spawn: () => spawnDbWorker(path.join(buildDir, 'db-worker.cjs'), log), log });
  const keys = createKeyStore({ safeStorage, log });
  host.onChanged((convId) => broadcast(chatChanged, { convId }));
  // After a sleep the socket may look open but be dead (the peer forgot it); don't wait for the
  // 25 s liveness check or the backoff timer.
  powerMonitor.on('resume', () => host.reconnectNow());
  // Back to the front (spec §6.3 getDifference triggers): any DeskFlow window that gets focus.
  app.on('browser-window-focus', () => host.front());
  const media = createChatMedia({
    log,
    db,
    chat: host,
    getToken,
    identity: () => {
      const saved = settings.view().settings.chat;
      return saved ? { chatDir: chatDirFor(userDataDir, saved), user: saved.user, device: saved.device } : null;
    },
  });
  registerMediaProtocol({ protocol, resolve: media.resolve, resolveReactPart: (sha256) => readReactPart(reactPartsDir(userDataDir), sha256), log });
  // A window that closed leaves the tracker, so the broker drops it the next time it looks.
  const ports = createPortBroker({
    hosts: { chat: host, db },
    newChannel: () => new MessageChannelMain(),
    window: (id) => (windows.trusted.has(id) ? (webContents.fromId(id) ?? null) : null),
    dalSession: () => {
      const saved = settings.view().settings.chat;
      const target = db.openTarget();
      if (!chat.dalReady() || !saved || target?.file !== path.join(chatDirFor(userDataDir, saved), 'chat.db')) return null;
      return `${saved.user}@${saved.device}`;
    },
    log,
  });
  host.onNeedDal(() => ports.relinkHosts());
  const announce = () => broadcast(chatStatusChanged, chat.currentStatus());
  const chat = makeChatHandlers({
    host,
    db,
    keys,
    log,
    changed: announce,
    settings,
    userDataDir,
    onSignedOut: media.signedOut,
    files: {
      pickFile: dialogs.pickFile,
      pickSavePath: dialogs.pickSavePath,
      stat,
      copy: (from, to) => copyAsDownload(from, to, log),
    },
    media,
    ports,
    auth,
    servers,
    ...(server && { server }),
    directory: createDirectoryClient({ baseUrl: authUrl, getToken: () => auth.getToken() }),
  });
  host.onStatus(announce);
  host.onUploadProgress((progress) => broadcast(chatUploadProgress, progress));
  host.onReactEvent((event) => broadcast(chatReactEvent, event));
  host.onReactLibraryChanged(() => broadcast(chatReactLibraryChanged, {}));

  return {
    handlers: {
      [chatStatus.name]: chat.status,
      [chatLogin.name]: chat.login,
      [chatLogout.name]: chat.logout,
      [chatTryAgain.name]: chat.tryAgain,
      [chatSearchUsers.name]: chat.searchUsers,
      [chatCreateConversation.name]: chat.createConversation,
      [chatConversationTitles.name]: chat.conversationTitles,
      [chatPresence.name]: chat.presence,
      [chatReactPartText.name]: makeReactPartTextHandler(reactPartsDir(userDataDir)),
      [chatAttach.name]: chat.attach,
      [chatSaveAttachment.name]: chat.saveAttachment,
      [chatOpenPort.name]: chat.openPort,
      [chatResetData.name]: chat.resetData,
    },
    /** Signs back in as the saved identity: loads the key, opens the database, then forks the chat process. */
    resume(): void {
      chat.resume().catch((err: unknown) => log.error('chat.resume_failed', { err }));
    },
    dispose: async () => {
      await host.dispose();
      await db.dispose();
    },
  };
}
