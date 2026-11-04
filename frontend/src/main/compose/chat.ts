import { execFile } from 'node:child_process';
import { copyFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { app, type BrowserWindow, MessageChannelMain, powerMonitor, protocol, safeStorage, webContents } from 'electron';
import { chatLegacyDraftStatus, chatAttach, chatConfigure, chatOpenPort, chatResetData, chatSaveAttachment, chatStatus } from '../../shared/ipc/channels/chat';
import { chatChanged, chatStatusChanged, chatUploadProgress } from '../../shared/ipc/events';
import type { Logger } from '../../platform/logger';
import { createChatHost } from '../chat/chat-host';
import { createChatMedia } from '../chat/chat-media';
import { createDbHost } from '../db/db-host';
import { createKeyStore } from '../db/key-store';
import { spawnDbWorker } from '../db/spawn-db';
import { archiveLegacy, hasLegacy } from '../migration/legacy-files';
import { createLegacySource } from '../migration/legacy-source';
import { createMigrationHost } from '../migration/migration-host';
import { isMigrationWindow, openMigrationWindow } from '../migration/migration-window';
import { createPortBroker } from '../ports/port-broker';
import { spawnChatWorker } from '../chat/spawn-chat';
import { chatDirFor, makeChatHandlers } from '../ipc/handlers/chat';
import { registerMediaProtocol } from '../media/media-protocol';
import { markAsDownloaded } from '../security/quarantine';
import type { SettingsService } from '../settings/settings-service';
import type { Dialogs } from '../shell/dialogs';
import type { WindowTracker } from '../windows/window-tracker';
import type { Broadcast } from './ipc';

export interface ChatDeps {
  log: Logger;
  settings: SettingsService;
  broadcast: Broadcast;
  windows: WindowTracker<BrowserWindow>;
  dialogs: Pick<Dialogs<BrowserWindow>, 'pickFile' | 'pickSavePath'>;
  buildDir: string;
  sqliteUrl: string;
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

export function composeChat({ log, settings, broadcast, windows, dialogs, buildDir, sqliteUrl }: ChatDeps) {
  const userDataDir = app.getPath('userData');
  const host = createChatHost({ spawn: () => spawnChatWorker(path.join(buildDir, 'chat-worker.cjs'), log), log });
  const db = createDbHost({ spawn: () => spawnDbWorker(path.join(buildDir, 'db-worker.cjs'), log), log });
  const keys = createKeyStore({ safeStorage, log });
  host.onChanged((convId) => broadcast(chatChanged, { convId }));
  // After a sleep the socket may look open but be dead (the peer forgot it); don't wait for the
  // 25 s liveness check or the backoff timer.
  powerMonitor.on('resume', () => host.reconnectNow());
  const media = createChatMedia({
    log,
    db,
    chat: host,
    identity: () => {
      const saved = settings.view().settings.chat;
      return saved ? { chatDir: chatDirFor(userDataDir, saved), user: saved.user, device: saved.device } : null;
    },
  });
  registerMediaProtocol({ protocol, resolve: media.resolve, log });
  const migration = createMigrationHost({
    open: () => openMigrationWindow({ preloadPath: path.join(buildDir, 'preload-sqlite.cjs'), url: sqliteUrl, log }),
    db,
    source: (dir) => createLegacySource({ dir, log }),
    newChannel: () => new MessageChannelMain(),
    log,
  });
  // A window that closed leaves the tracker, so the broker drops it the next time it looks.
  const ports = createPortBroker({
    hosts: { chat: host, db },
    newChannel: () => new MessageChannelMain(),
    window: (id) => (windows.trusted.has(id) ? (webContents.fromId(id) ?? null) : null),
    dalTarget: () => migration.target(),
    dalSession: () => {
      const saved = settings.view().settings.chat;
      const target = db.openTarget();
      if (!saved || target?.file !== path.join(chatDirFor(userDataDir, saved), 'chat.db')) return null;
      return `${saved.user}@${saved.server}@${saved.device}`;
    },
    dalWindow: (id) => (isMigrationWindow(id) ? (webContents.fromId(id) ?? null) : null),
    log,
  });
  migration.onActive(() => ports.retargetDal());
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
    migration,
    hasLegacy,
    archiveLegacy: (dir) => archiveLegacy(dir, log),
  });
  host.onStatus(announce);
  host.onUploadProgress((progress) => broadcast(chatUploadProgress, progress));

  return {
    handlers: {
      [chatStatus.name]: chat.status,
      [chatLegacyDraftStatus.name]: chat.legacyDraftStatus,
      [chatConfigure.name]: chat.configure,
      [chatAttach.name]: chat.attach,
      [chatSaveAttachment.name]: chat.saveAttachment,
      [chatOpenPort.name]: chat.openPort,
      [chatResetData.name]: chat.resetData,
    },
    /** Signs back in as the saved identity: loads the key, opens the database, then forks the chat process. */
    resume(): void {
      chat.resume().catch((err: unknown) => log.error('chat.resume_failed', { err }));
    },
    shutdownMigration: () => migration.shutdown(),
    dispose: async () => {
      await migration.shutdown();
      await host.dispose();
      await db.dispose();
    },
  };
}
