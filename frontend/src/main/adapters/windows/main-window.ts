import { BrowserWindow, type WebContents } from 'electron';
import type { Logger } from '@platform/logger';
import { reactionConfigArg, type ReactionConfig } from '@shared/reaction-config';
import { secureWebPreferences } from '../security/web-prefs';
import { shouldReload } from './recovery';

export interface MainWindowOptions {
  preloadPath: string;
  startUrl: string;
  backgroundColor: string;
  packaged: boolean;
  log: Logger;
  /** REACTION_* from the env / .env, handed to the page through the preload. */
  reaction: ReactionConfig;
  /** The renderer died out of memory (before the reload): the power ladder starts the reloaded page at reduced. */
  onOom?(): void;
  /** Each time the page loads (first load, reload): the power ladder sends it the machine's signals. */
  onLoad?(webContents: WebContents): void;
}

export function createMainWindow(opts: MainWindowOptions): BrowserWindow {
  const win = new BrowserWindow({
    width: 1100,
    height: 720,
    show: false,
    title: 'DeskFlow',
    backgroundColor: opts.backgroundColor,
    webPreferences: { ...secureWebPreferences(opts.preloadPath, { packaged: opts.packaged }), additionalArguments: [reactionConfigArg(opts.reaction)] },
  });
  win.once('ready-to-show', () => win.show());
  let lastReloadAt: number | null = null;
  win.webContents.on('render-process-gone', (_event, details) => {
    opts.log.error('window.render_process_gone', { reason: details.reason, exitCode: details.exitCode });
    if (details.reason === 'oom') opts.onOom?.();
    // Unsaved editor text died with the renderer; everything else (workspaces, settings, chat
    // outbox) lives in main or the chat process, so a reload restores a working window.
    if (!win.isDestroyed() && shouldReload(details.reason, lastReloadAt, Date.now())) {
      lastReloadAt = Date.now();
      win.webContents.reload();
    }
  });
  win.webContents.on('did-finish-load', () => opts.onLoad?.(win.webContents));
  win.loadURL(opts.startUrl).catch((err: unknown) => opts.log.error('window.load_failed', { err }));
  return win;
}
