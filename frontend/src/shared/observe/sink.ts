// The observe sink: where an event goes besides the log. It batches events and POSTs them as NDJSON to the local collector
// (scripts/observe/collector.mjs). Test harness only: it is built when observing is on, and when it is off nothing is ever fetched.
//
// The app must keep working with the collector down. So the sink never throws, never waits for the network on the caller's
// path, keeps at most OBSERVE_BUFFER_CAP events (the oldest go first) and says so ONCE per outage, not once per event. While the
// collector is down it retries with a growing pause (1 s, 2 s, ... 30 s) so a dead collector costs one failed request every so often.
import type { ObserveEvent } from './event';

export const DEFAULT_OBSERVE_URL = 'http://127.0.0.1:7090';
/** A batch goes out every second, or as soon as this many events are waiting. */
export const OBSERVE_BATCH_MS = 1000;
export const OBSERVE_BATCH_MAX = 200;
/** Events kept while the collector cannot be reached; beyond it the oldest are dropped. */
export const OBSERVE_BUFFER_CAP = 5000;
const RETRY_MAX_MS = 30_000;

/** The collector's origin for a CSP `connect-src`, when observing is on (the switch's url, else the default); undefined when off. */
export function observeOriginOf(sw: { url?: string } | undefined): string | undefined {
  if (!sw) return undefined;
  try {
    return new URL(sw.url ?? DEFAULT_OBSERVE_URL).origin;
  } catch {
    return undefined;
  }
}

export interface HttpSinkOptions {
  /** The collector's base URL (no path). Default `http://127.0.0.1:7090`. */
  url?: string;
  /** Test seams. */
  fetch?: typeof fetch;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
  /** One call per outage. Default: console.warn. */
  warn?(event: string, fields?: Record<string, unknown>): void;
}

export interface HttpSink {
  /** Queues an event. Never throws, never waits. */
  push(event: ObserveEvent): void;
  /** Sends what is buffered now (one try per batch); resolves when it is done or the collector refused. */
  flush(): Promise<void>;
  /** Sends what is left, stops the timer; later pushes are ignored. */
  dispose(): Promise<void>;
  /** Events waiting to be sent (for tests and the live page's own health). */
  buffered(): number;
}

export function createHttpSink(opts: HttpSinkOptions = {}): HttpSink {
  const target = `${(opts.url ?? DEFAULT_OBSERVE_URL).replace(/\/+$/, '')}/events`;
  const setTimer = opts.setTimer ?? ((fn, ms) => {
    const handle = setTimeout(fn, ms);
    // A pending batch must not keep a Node process (the chat process, a test) alive.
    (handle as { unref?: () => void }).unref?.();
    return handle;
  });
  const clearTimer = opts.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const warn = opts.warn ?? ((event, fields) => console.warn(event, fields ?? ''));

  let buffer: ObserveEvent[] = [];
  let timer: unknown;
  let sending: Promise<void> | null = null;
  let down = false;
  let failures = 0;
  let disposed = false;

  const arm = (ms: number) => {
    if (timer !== undefined || disposed) return;
    timer = setTimer(() => { timer = undefined; void flush(); }, ms);
  };
  const retryMs = () => Math.min(RETRY_MAX_MS, OBSERVE_BATCH_MS * 2 ** Math.max(0, failures - 1));

  async function post(batch: ObserveEvent[]): Promise<boolean> {
    try {
      const body = `${batch.map((e) => JSON.stringify(e)).join('\n')}\n`;
      // text/plain keeps it a CORS "simple request": no preflight for the web page that posts across ports.
      const res = await (opts.fetch ?? globalThis.fetch)(target, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body });
      return res.ok;
    } catch {
      return false;
    }
  }

  async function drain(): Promise<void> {
    while (buffer.length > 0) {
      const batch = buffer.splice(0, OBSERVE_BATCH_MAX);
      if (await post(batch)) {
        down = false;
        failures = 0;
        continue;
      }
      // Put the batch back in front of what came meanwhile, then drop the oldest beyond the cap.
      buffer = batch.concat(buffer);
      if (buffer.length > OBSERVE_BUFFER_CAP) buffer = buffer.slice(buffer.length - OBSERVE_BUFFER_CAP);
      failures += 1;
      if (!down) {
        down = true;
        warn('observe.sink_down', { url: target, buffered: buffer.length, cap: OBSERVE_BUFFER_CAP });
      }
      arm(retryMs());
      return;
    }
  }

  function flush(): Promise<void> {
    if (timer !== undefined) { clearTimer(timer); timer = undefined; }
    // One drain at a time: a flush that finds one running waits for it, then looks again.
    sending = (sending ?? Promise.resolve()).then(drain).finally(() => { sending = null; });
    return sending;
  }

  return {
    push(event) {
      if (disposed) return;
      try {
        buffer.push(event);
        if (buffer.length > OBSERVE_BUFFER_CAP) buffer.splice(0, buffer.length - OBSERVE_BUFFER_CAP);
        // While the collector is down only the backoff timer tries again.
        if (down) { arm(retryMs()); return; }
        if (buffer.length >= OBSERVE_BATCH_MAX) void flush();
        else arm(OBSERVE_BATCH_MS);
      } catch {
        // Observing must never break what it watches.
      }
    },
    flush,
    async dispose() {
      if (disposed) return;
      if (timer !== undefined) { clearTimer(timer); timer = undefined; }
      if (!down) await flush();
      disposed = true;
      buffer = [];
    },
    buffered: () => buffer.length,
  };
}
