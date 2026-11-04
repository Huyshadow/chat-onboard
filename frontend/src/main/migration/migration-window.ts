import { app, BrowserWindow, type MessagePortMain } from 'electron';
import type { Logger } from '../../platform/logger';
import { createEmitter } from '../../platform/emitter';
import { secureWebPreferences } from '../security/web-prefs';

export interface MigrationWindow {
  readonly webContentsId: number;
  postPorts(event: string, ports: MessagePortMain[]): void;
  onGone(listener: () => void): () => void;
  close(): void;
}

const hidden = new Set<number>();

export const isMigrationWindow = (webContentsId: number): boolean => hidden.has(webContentsId);

export function openMigrationWindow(opts: { preloadPath: string; url: string; log: Logger }): MigrationWindow {
  const { log } = opts;
  const win = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    webPreferences: secureWebPreferences(opts.preloadPath, { packaged: app.isPackaged }),
  });
  const id = win.webContents.id;
  hidden.add(id);
  const gone = createEmitter<void>((err) => log.warn('migration.window_listener_failed', { err }));
  let announced = false;
  const announce = () => {
    if (announced) return;
    announced = true;
    gone.emit();
  };
  win.webContents.on('render-process-gone', (_event, details) => {
    log.error('migration.window_gone', { reason: details.reason, exitCode: details.exitCode });
    announce();
  });
  win.webContents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
    if (!isMainFrame) return;
    log.error('migration.window_load_failed', { code });
    announce();
  });
  win.once('closed', () => {
    hidden.delete(id);
    announce();
  });
  win.loadURL(opts.url).catch((err: unknown) => {
    log.error('migration.window_load_failed', { err });
    announce();
  });
  return {
    webContentsId: id,
    postPorts: (event, ports) => win.webContents.postMessage(event, null, ports),
    onGone: gone.on,
    close() {
      if (!win.isDestroyed()) win.destroy();
    },
  };
}
