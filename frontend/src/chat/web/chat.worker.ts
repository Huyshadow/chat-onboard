import { createLogger } from '../../platform/logger';
import { ToWorker, type FromWorker } from '../../shared/web-worker-protocol';
import { wsConnect } from '../adapters/server/ws-socket';
import { createBrowserRuntime, type BrowserRuntime } from '../browser-runtime';

// The only file that touches the Worker global: parse, build deps, forward. The rest never needs WebWorker types.
const post = (message: FromWorker) => self.postMessage(message);
const log = createLogger([(line) => console.log(line)], { worker: 'chat' });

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

async function readChatServer(): Promise<string> {
  const response = await fetch('/api/config', { cache: 'no-store' });
  const config: unknown = await response.json();
  if (!response.ok || typeof config !== 'object' || config === null || !('chatServer' in config) || typeof config.chatServer !== 'string') throw new Error('bad config');
  return config.chatServer;
}

readChatServer().then(
  (chatServer) => {
    runtime = createBrowserRuntime({
      post,
      locks: navigator.locks,
      idb: indexedDB,
      keyRange: IDBKeyRange,
      connect: wsConnect(new URL('/relay', self.location.origin.replace(/^http/, 'ws')).href),
      relayServer: chatServer,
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
