import { app, BrowserWindow, nativeTheme, webContents } from 'electron';
import { perfRendererReady } from '../../shared/ipc/channels/perf';
import type { Logger } from '../../platform/logger';
import { makePerfHandler } from '../ipc/handlers/perf';
import { summarizeMemory } from '../perf/memory';
import { createStartupClock } from '../perf/startup-clock';
import type { Dialogs } from '../shell/dialogs';
import { windowBackground } from '../shell/theme';
import { createMainWindow } from '../windows/main-window';
import { createQuitPolicy } from '../lifecycle/quit-policy';
import { installUnloadGuard } from '../windows/unload-guard';
import type { WindowTracker } from '../windows/window-tracker';

// Chromium tears a closed window's renderer down asynchronously; sampling at 'closed' would count it.
const MEMORY_SAMPLE_DELAY_MS = 1_000;

export interface WindowsDeps {
  log: Logger;
  /** When app.ready fired, on the performance.now() clock. */
  readyAt: number;
  windows: WindowTracker<BrowserWindow>;
  dialogs: Pick<Dialogs<BrowserWindow>, 'confirmDiscard'>;
  preloadPath: string;
  startUrl: string;
  shutdownMigration(): Promise<void>;
}

export function composeWindows({ log, readyAt, windows, dialogs, preloadPath, startUrl, shutdownMigration }: WindowsDeps) {
  const startup = createStartupClock({ now: () => performance.now(), log });
  startup.appReady(readyAt);

  // Once quitting has started the log stream may already be closed, and on Windows/Linux the last window's
  // close is part of the teardown, which is not the steady state the sample is for.
  let quitting = false;
  const quitPolicy = createQuitPolicy({
    platform: process.platform,
    visibleWindows: () => windows.trusted.size,
    shutdownMigration,
    quit: () => app.quit(),
    onError: (err) => log.warn('migration.stop_failed', { err }),
  });
  app.on('before-quit', () => {
    quitting = true;
    quitPolicy.beforeQuit();
  });

  function sampleMemory() {
    if (quitting) return;
    const sample = summarizeMemory({
      metrics: app.getAppMetrics(),
      main: process.memoryUsage(),
      windows: BrowserWindow.getAllWindows().length,
      webContents: webContents.getAllWebContents().length,
    });
    log.info('perf.memory', sample);
  }

  function open(): BrowserWindow {
    const win = createMainWindow({
      preloadPath,
      startUrl,
      backgroundColor: windowBackground(nativeTheme),
      packaged: app.isPackaged,
      log,
    });
    const id = win.webContents.id;
    windows.adopt(win);
    startup.windowCreated(id);
    win.once('ready-to-show', () => startup.windowShown(id));
    installUnloadGuard(win.webContents, () => dialogs.confirmDiscard(win), log);
    win.on('closed', () => {
      startup.windowClosed(id);
      setTimeout(sampleMemory, MEMORY_SAMPLE_DELAY_MS).unref();
      quitPolicy.windowClosed();
    });
    return win;
  }

  // With no listener Electron quits on its own when the last window closes, macOS included.
  app.on('window-all-closed', () => undefined);
  return {
    handlers: { [perfRendererReady.name]: makePerfHandler(startup) },
    openFirst(): void {
      windows.openWith(open);
      open();
      app.on('activate', () => {
        if (windows.trusted.size === 0) open();
      });
    },
  };
}
