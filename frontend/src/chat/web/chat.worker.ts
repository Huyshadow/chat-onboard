import { createLogger, parseLogLevel } from '../../platform/logger';
import { ToWorker, type FromWorker } from '../../shared/web-worker-protocol';
import { wsConnect } from '../adapters/server/ws-socket';
import { createBrowserRuntime, type BrowserRuntime } from '../browser-runtime';
import { chatServersOf, createWebDeviceSource, createWebTokenSource } from './web-token';

// The only file that touches the Worker global: parse, build deps, forward. The rest never needs WebWorker types.
const post = (message: FromWorker) => self.postMessage(message);
/** Baked in by vite.browser.config.ts: the lowest level that reaches the console ('warn' unless the build asked for more). */
declare const DESKFLOW_WEB_LOG_LEVEL: string;
const log = createLogger([(line) => console.log(line)], { worker: 'chat' }, undefined, parseLogLevel(DESKFLOW_WEB_LOG_LEVEL));

// React parts used to be an IndexedDB database of this name; they live in Cache Storage now. Dropping it frees the space
// (a blocked delete finishes once the old tab closes).
indexedDB.deleteDatabase('chat-react-parts');

// Messages that arrive before the bridge config does wait here, in order.
const queued: unknown[] = [];
let runtime: BrowserRuntime | null = null;

function dispatch(raw: unknown) {
  const parsed = ToWorker.safeParse(raw);
  if (!parsed.success) {
    log.warn('chat.bad_message');
    return;
  }
  runtime?.handle(parsed.data);
}

self.onmessage = (event: MessageEvent<unknown>) => {
  if (runtime) dispatch(event.data);
  else queued.push(event.data);
};

async function readChatServers() {
  const response = await fetch('/api/config', { cache: 'no-store' });
  if (!response.ok) throw new Error('bad config');
  return chatServersOf(await response.json());
}

readChatServers().then(
  (servers) => {
    runtime = createBrowserRuntime({
      post,
      locks: navigator.locks,
      idb: indexedDB,
      keyRange: IDBKeyRange,
      ...(self.isSecureContext && { caches: self.caches }),
      connect: wsConnect(new URL('/relay', self.location.origin.replace(/^http/, 'ws')).href),
      servers,
      getToken: createWebTokenSource(),
      deviceId: createWebDeviceSource(),
      log,
      schedule: (fn, ms) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
      now: Date.now,
      newId: () => crypto.randomUUID(),
    });
    for (const raw of queued.splice(0)) dispatch(raw);
  },
  (err: unknown) => {
    log.error('chat.config_failed', { err });
    post({ type: 'status', state: 'error', message: 'Could not read the bridge config.' });
  },
);
