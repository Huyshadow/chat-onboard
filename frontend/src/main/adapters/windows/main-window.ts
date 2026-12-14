import { BrowserWindow, type WebContents } from 'electron';
import type { Logger } from '@platform/logger';
import { reactionConfigArg, type ReactionConfig } from '@shared/reaction-config';
import { secureWebPreferences } from '../security/web-prefs';
import { isRecoverable, OOM_WINDOW_MS, shouldReload, tooManyOoms } from './recovery';

export interface MainWindowOptions {
  preloadPath: string;
  startUrl: string;
  backgroundColor: string;
  packaged: boolean;
  log: Logger;
  /** REACTION_* from the env / .env, handed to the page through the preload. */
  reaction: ReactionConfig;
  /** The renderer died out of memory (before the reload): the power ladder starts the reloaded page at reduced, or minimal after two. */
  onOom?(): void;
  /** The renderer died and the window did not reload on its own (out of memory too often, or a second crash within the cooldown). */
  onGaveUp?(win: BrowserWindow, reason: string): void;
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
  let ooms: number[] = [];
  win.webContents.on('render-process-gone', (_event, details) => {
    opts.log.error('window.render_process_gone', { reason: details.reason, exitCode: details.exitCode });
    const now = Date.now();
    if (details.reason === 'oom') {
      ooms = [...ooms.filter((at) => now - at < OOM_WINDOW_MS), now];
      opts.onOom?.();
    }
    if (win.isDestroyed()) return;
    // Unsaved editor text died with the renderer; everything else (workspaces, settings, chat
    // outbox) lives in main or the chat process, so a reload restores a working window.
    const giveUp = details.reason === 'oom' && tooManyOoms(ooms, now);
    if (!giveUp && shouldReload(details.reason, lastReloadAt, now)) {
      lastReloadAt = now;
      win.webContents.reload();
    } else if (isRecoverable(details.reason)) {
      opts.log.error('window.reload_gave_up', { reason: details.reason, ooms: ooms.length });
      opts.onGaveUp?.(win, details.reason);
    }
  });
  win.webContents.on('did-finish-load', () => opts.onLoad?.(win.webContents));
  win.loadURL(opts.startUrl).catch((err: unknown) => opts.log.error('window.load_failed', { err }));
  return win;
}
