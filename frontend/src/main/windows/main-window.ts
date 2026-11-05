import { BrowserWindow } from 'electron';
import type { Logger } from '../../platform/logger';
import { secureWebPreferences } from '../adapters/security/web-prefs';
import { shouldReload } from './recovery';

export interface MainWindowOptions {
  preloadPath: string;
  startUrl: string;
  backgroundColor: string;
  packaged: boolean;
  log: Logger;
}

export function createMainWindow(opts: MainWindowOptions): BrowserWindow {
  const win = new BrowserWindow({
    width: 1100,
    height: 720,
    show: false,
    title: 'DeskFlow',
    backgroundColor: opts.backgroundColor,
    webPreferences: secureWebPreferences(opts.preloadPath, { packaged: opts.packaged }),
  });
  win.once('ready-to-show', () => win.show());
  let lastReloadAt: number | null = null;
  win.webContents.on('render-process-gone', (_event, details) => {
    opts.log.error('window.render_process_gone', { reason: details.reason, exitCode: details.exitCode });
    // Unsaved editor text died with the renderer; everything else (workspaces, settings, chat
    // outbox) lives in main or the chat process, so a reload restores a working window.
    if (!win.isDestroyed() && shouldReload(details.reason, lastReloadAt, Date.now())) {
      lastReloadAt = Date.now();
      win.webContents.reload();
    }
  });
  win.loadURL(opts.startUrl).catch((err: unknown) => opts.log.error('window.load_failed', { err }));
  return win;
}
