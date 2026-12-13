import { app, BrowserWindow, nativeTheme, powerMonitor, webContents } from 'electron';
import { execFile } from 'node:child_process';
import { perfRendererReady } from '@shared/ipc/channels/perf';
import type { Logger } from '@platform/logger';
import { makePerfHandler } from '../adapters/ipc/handlers/perf';
import { summarizeMemory } from '../adapters/perf/memory';
import { createStartupClock } from '../adapters/perf/startup-clock';
import type { Dialogs } from '../adapters/shell/dialogs';
import { windowBackground } from '../adapters/shell/theme';
import { existsSync } from 'node:fs';
import { parseReactionConfig } from '@shared/reaction-config';
import { createMainWindow } from '../adapters/windows/main-window';
import { createPowerSignals, parseLowPowerMode, type PowerSignalsSource } from '../adapters/power/power-signals';
import { powerSignals } from '@shared/ipc/events';
import type { Broadcast } from './ipc';
import { createQuitPolicy } from '../adapters/lifecycle/quit-policy';
import { installUnloadGuard } from '../adapters/windows/unload-guard';
import type { WindowTracker } from '../adapters/windows/window-tracker';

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
  broadcast: Broadcast;
}

// The reaction power ladder's machine side (REACTION_POWER_LADDER=1): powerMonitor, the memory poll and macOS Low Power Mode.
function startPowerSignals(oomMs: number, broadcast: Broadcast): PowerSignalsSource {
  return createPowerSignals({
    monitor: {
      isOnBatteryPower: () => powerMonitor.isOnBatteryPower(),
      thermalState: () => (process.platform === 'darwin' ? powerMonitor.getCurrentThermalState() : undefined),
      subscribe({ battery, thermal, speedLimit }) {
        powerMonitor.on('on-battery', () => battery(true));
        powerMonitor.on('on-ac', () => battery(false));
        powerMonitor.on('thermal-state-change', (details) => thermal(details.state));
        powerMonitor.on('speed-limit-change', (details) => speedLimit(details.limit));
      },
    },
    memory: () => process.getSystemMemoryInfo(),
    ...(process.platform === 'darwin' && {
      lowPowerMode: () => new Promise<boolean | undefined>((resolve) => {
        execFile('pmset', ['-g'], { timeout: 5_000 }, (err, stdout) => resolve(err ? undefined : parseLowPowerMode(stdout)));
      }),
    }),
    oomMs,
    onChange: (signals) => broadcast(powerSignals, signals),
    setInterval: (fn, ms) => setInterval(fn, ms),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
  });
}

export function composeWindows({ log, readyAt, windows, dialogs, preloadPath, startUrl, broadcast }: WindowsDeps) {
  // REACTION_* (renderer benchmark): the process env wins; an unpackaged run also reads frontend/.env, as `pnpm web` does.
  if (!app.isPackaged && existsSync('.env')) process.loadEnvFile('.env');
  const reaction = parseReactionConfig(process.env, (reason) => log.warn('reaction_config.invalid', { reason }));
  const power = reaction.powerLadder ? startPowerSignals(reaction.powerOomMs, broadcast) : null;
  const startup = createStartupClock({ now: () => performance.now(), log });
  startup.appReady(readyAt);

  // Once quitting has started the log stream may already be closed, and on Windows/Linux the last window's
  // close is part of the teardown, which is not the steady state the sample is for.
  let quitting = false;
  const quitPolicy = createQuitPolicy({
    platform: process.platform,
    visibleWindows: () => windows.trusted.size,
    quit: () => app.quit(),
  });
  app.on('before-quit', () => {
    quitting = true;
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
      reaction,
      ...(power && {
        onOom: () => power.markOom(),
        onLoad: (contents) => contents.send(powerSignals.name, power.current()),
      }),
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
