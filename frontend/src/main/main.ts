import path from 'node:path';
import { app, BrowserWindow, dialog } from 'electron';
import { composeChat } from './compose/chat';
import { composeIpc } from './compose/ipc';
import { composeLogging } from './compose/logging';
import { composeObserve } from './compose/observe';
import { composeSecurity, registerSchemes } from './compose/security';
import { composeSettings } from './compose/settings';
import { composeWindows } from './compose/windows';
import { createDisposableStack } from './adapters/lifecycle/disposables';
import { installQuitFlush } from './adapters/lifecycle/quit-flush';
import { APP_ORIGIN } from './adapters/security/origins';
import { createDialogs } from './adapters/shell/dialogs';
import { parseServerList } from '@chat/adapters/server/server-list';
import { useRemoteMediaBase } from '@chat/adapters/media/base-url';
import { readServerChoice, remoteEndpoints, saveServerChoice } from './adapters/chat/remote-server';
import { runPreReady } from './startup';
import { observeFromEnv } from '@shared/observe/event';
import { createWindowTracker } from './adapters/windows/window-tracker';

/** Baked in by vite.main.config.ts: the remote server of a build made for one tunnel, or '' for this Mac's own servers. */
declare const DESKFLOW_DEFAULT_SERVER: string;

const devServerUrl = MAIN_WINDOW_VITE_DEV_SERVER_URL || undefined;

/** Test harness only (never in a packaged build): with CHAT_OBSERVE=1 the window's URL carries ?observe=1 (and the run id) so the Page's reaction lane emits its events too. */
function withObserveQuery(url: string): string {
  const observe = observeFromEnv(process.env, app.isPackaged);
  if (!observe) return url;
  const withQuery = new URL(url);
  withQuery.searchParams.set('observe', '1');
  if (observe.runId) withQuery.searchParams.set('run_id', observe.runId);
  return withQuery.toString();
}
const windows = createWindowTracker<BrowserWindow>({
  allWindows: () => BrowserWindow.getAllWindows(),
  focusedWindow: () => BrowserWindow.getFocusedWindow(),
});

async function bootstrap(): Promise<void> {
  // performance.now() in main counts from process start, so this includes Electron's own init.
  const readyAt = performance.now();
  const logging = await composeLogging();
  const { log } = logging;
  // Chat flushes before the log closes.
  const shutdown = createDisposableStack();
  shutdown.use(logging);
  const services = shutdown.use(createDisposableStack());
  installQuitFlush(app, () => shutdown.dispose());

  const { origins } = composeSecurity({ log, devServerUrl, rendererDir: path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}`) });
  const ipc = composeIpc({ log, origins, windows });
  const dialogs = createDialogs({ dialog, parent: () => windows.current(), downloadsDir: () => app.getPath('downloads') });
  // Settings load before the first window so its background and first paint already use the saved theme.
  const settings = await composeSettings({ log, broadcast: ipc.broadcast });
  // A remote server (CHAT_REMOTE_URL, else the login form's saved Server field, else the build's default) replaces the loopback addresses: the
  // chat worker inherits CHAT_RELAY_URL and CHAT_CORE_URL, and the chat servers keep their names, which the bridge's relay knows.
  const serverFile = path.join(app.getPath('userData'), 'server-url');
  const remote = process.env.CHAT_REMOTE_URL || (await readServerChoice(serverFile)) || DESKFLOW_DEFAULT_SERVER || null;
  const endpoints = remote ? remoteEndpoints(remote) : null;
  if (endpoints) {
    process.env.CHAT_RELAY_URL = endpoints.relay;
    process.env.CHAT_CORE_URL = endpoints.core;
    useRemoteMediaBase(endpoints.core);
    log.info('chat.remote_server', { origin: remote });
  } else {
    // A restart from the Server field carries this process's environment: back on this Mac, none of it may stay.
    delete process.env.CHAT_RELAY_URL;
    delete process.env.CHAT_CORE_URL;
  }
  const server = {
    current: remote || null,
    async choose(origin: string | null) {
      await saveServerChoice(serverFile, origin);
      app.relaunch();
      app.quit();
    },
  };
  const chat = services.use(composeChat({ log, settings: settings.service, broadcast: ipc.broadcast, windows, dialogs, buildDir: __dirname, servers: parseServerList(process.env.CHAT_SERVER ?? '127.0.0.1:7001,127.0.0.1:7002'), authUrl: endpoints?.auth ?? process.env.CHAT_AUTH_URL ?? 'http://127.0.0.1:8100', server }));
  // Test harness only (CHAT_OBSERVE=1): CPU, memory and GPU of the app to the collector; the device is the signed-in one.
  services.use(composeObserve({ log, device: () => settings.service.view().settings.chat?.device }));
  const shown = composeWindows({
    log,
    readyAt,
    windows,
    dialogs,
    preloadPath: path.join(__dirname, 'preload.cjs'),
    startUrl: withObserveQuery(devServerUrl ?? `${APP_ORIGIN}/index.html`),
    broadcast: ipc.broadcast,
  });

  ipc.register({
    ...ipc.handlers,
    ...shown.handlers,
    ...settings.handlers,
    ...chat.handlers,
  });
  shown.openFirst();
  // Signing back in forks the chat process; the window is created first so the fork does not hold it up.
  chat.resume();
  log.info('app.ready', { packaged: app.isPackaged, dev: Boolean(devServerUrl), gpu: app.getGPUFeatureStatus() });
}

runPreReady({
  app,
  argv: process.argv,
  gpuOff: process.env.CHAT_GPU === 'off',
  platform: process.platform,
  registerSchemes,
  runSquirrel: () => app.quit(),
  writeStderr: (text) => process.stderr.write(text),
  listen: () => { app.on('second-instance', () => windows.show()); },
  bootstrap,
});
