// The observe sink: where an event goes besides the log. It batches events and POSTs them as NDJSON to the local collector
// (scripts/observe/collector.mjs). Test harness only: it is built when observing is on, and when it is off nothing is ever fetched.
//
// The app must keep working with the collector down. So the sink never throws, never waits for the network on the caller's
// path, keeps at most OBSERVE_BUFFER_CAP events (the oldest go first) and says so ONCE per outage, not once per event. While the
// collector is down it retries with a growing pause (1 s, 2 s, ... 30 s) so a dead collector costs one failed request every so often,
// and a batch is tried at most OBSERVE_MAX_ATTEMPTS times: then it is dropped (and that is said once). A permanent 4xx answer drops the
// batch at once, since sending the same bytes again cannot change it. Every such refusal is also reported through `onRefused` (the composition
// root turns it into an `observe.refused {status, dropped}` event), so the events a run lost are named in the run, not only in a console.
import type { ObserveEvent } from './event';

export const DEFAULT_OBSERVE_URL = 'http://127.0.0.1:7090';
/** A batch goes out every second, or as soon as this many events are waiting. */
export const OBSERVE_BATCH_MS = 1000;
export const OBSERVE_BATCH_MAX = 200;
/** Events kept while the collector cannot be reached; beyond it the oldest are dropped. */
export const OBSERVE_BUFFER_CAP = 5000;
const RETRY_MAX_MS = 30_000;
/** A batch the collector does not take is tried this many times (about 90 s with the backoff), then dropped. */
export const OBSERVE_MAX_ATTEMPTS = 8;
/** `sendBeacon` and a keepalive fetch share a 64 KB budget; a leaving page's events go in parts below it. */
const BEACON_MAX_BYTES = 60_000;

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
  /**
   * Every batch the collector refused for good (a 4xx other than 408/429), with its status and how many events were dropped; unlike `warn` it is
   * not once per outage. Not called for a batch made only of `observe.refused` events (reporting a refusal must not feed itself).
   */
  onRefused?(info: { status: number; dropped: number }): void;
  /** Hands a body to the browser to send even as the page unloads; false when it refuses. Default: `navigator.sendBeacon`. */
  beacon?(url: string, body: string): boolean;
}

export interface HttpSink {
  /** Queues an event. Never throws, never waits. */
  push(event: ObserveEvent): void;
  /** Sends what is buffered now (one try per batch); resolves when it is done or the collector refused. */
  flush(): Promise<void>;
  /**
   * For a page that is going away (`pagehide`): hands everything buffered to the beacon (a keepalive fetch when the browser refuses) and
   * empties the buffer. Nothing is awaited and nothing is retried: the page will not be there to try again.
   */
  flushNow(): void;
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

  const beacon = opts.beacon ?? ((url: string, body: string): boolean => {
    const nav = (globalThis as { navigator?: { sendBeacon?: (u: string, b: string) => boolean } }).navigator;
    return typeof nav?.sendBeacon === 'function' ? nav.sendBeacon(url, body) : false;
  });
  const ndjson = (batch: ObserveEvent[]) => `${batch.map((e) => JSON.stringify(e)).join('\n')}\n`;

  let buffer: ObserveEvent[] = [];
  let timer: unknown;
  let sending: Promise<void> | null = null;
  let down = false;
  /** Consecutive failed tries of the batch at the front (and the backoff step). */
  let failures = 0;
  // One warning per outage for each thing worth saying; a success starts a new outage's worth.
  let gaveUp = false;
  let rejected = false;
  let disposed = false;

  const arm = (ms: number) => {
    if (timer !== undefined || disposed) return;
    timer = setTimer(() => { timer = undefined; void flush(); }, ms);
  };
  const retryMs = () => Math.min(RETRY_MAX_MS, OBSERVE_BATCH_MS * 2 ** Math.max(0, failures - 1));

  /** ok; retry (down, a 5xx, a timeout, throttled); reject (the collector read it and said no for good). */
  async function post(batch: ObserveEvent[]): Promise<{ result: 'ok' | 'retry' } | { result: 'reject'; status: number }> {
    try {
      // text/plain keeps it a CORS "simple request": no preflight for the web page that posts across ports.
      const res = await (opts.fetch ?? globalThis.fetch)(target, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: ndjson(batch) });
      if (res.ok) return { result: 'ok' };
      const permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
      return permanent ? { result: 'reject', status: res.status } : { result: 'retry' };
    } catch {
      return { result: 'retry' };
    }
  }

  async function drain(): Promise<void> {
    while (buffer.length > 0) {
      const batch = buffer.splice(0, OBSERVE_BATCH_MAX);
      const out = await post(batch);
      if (out.result === 'ok') {
        down = false;
        failures = 0;
        gaveUp = false;
        rejected = false;
        continue;
      }
      if (out.result === 'reject') {
        // The same bytes would get the same answer: drop the batch, say so once, carry on with what came after it.
        if (opts.onRefused && !batch.every((e) => e.event === 'observe.refused')) {
          try { opts.onRefused({ status: out.status, dropped: batch.length }); } catch { /* observing must never break what it watches */ }
        }
        if (!rejected) {
          rejected = true;
          warn('observe.sink_rejected', { url: target, status: out.status, dropped: batch.length });
        }
        continue;
      }
      failures += 1;
      if (!down) {
        down = true;
        warn('observe.sink_down', { url: target, buffered: batch.length + buffer.length, cap: OBSERVE_BUFFER_CAP });
      }
      if (failures >= OBSERVE_MAX_ATTEMPTS) {
        // Tried enough: this batch is gone. The next events start a fresh count (the collector may be back by then).
        if (!gaveUp) {
          gaveUp = true;
          warn('observe.sink_dropped', { url: target, dropped: batch.length, attempts: failures });
        }
        failures = 0;
        if (buffer.length > 0) arm(RETRY_MAX_MS);
        return;
      }
      // Put the batch back in front of what came meanwhile, then drop the oldest beyond the cap.
      buffer = batch.concat(buffer);
      if (buffer.length > OBSERVE_BUFFER_CAP) buffer = buffer.slice(buffer.length - OBSERVE_BUFFER_CAP);
      arm(retryMs());
      return;
    }
  }

  // A drain that is chained but has not started yet will see everything buffered by the time it does, so a flush that finds one
  // waiting returns it instead of chaining another (a burst of pushes then costs one waiting drain, not one per push).
  let queued = false;
  function flush(): Promise<void> {
    if (timer !== undefined) { clearTimer(timer); timer = undefined; }
    if (queued && sending) return sending;
    // One drain at a time: a flush that finds one running waits for it, then looks again. `sending` always names the LAST drain
    // chained, and a drain that ends only clears it when no later one was chained behind it.
    queued = true;
    const run: Promise<void> = (sending ?? Promise.resolve()).then(() => { queued = false; return drain(); }).finally(() => { if (sending === run) sending = null; });
    sending = run;
    return run;
  }

  function flushNow(): void {
    if (timer !== undefined) { clearTimer(timer); timer = undefined; }
    if (disposed || buffer.length === 0) return;
    const rest = buffer;
    buffer = [];
    let part: ObserveEvent[] = [];
    let size = 0;
    const send = () => {
      if (part.length === 0) return;
      const body = ndjson(part);
      part = [];
      size = 0;
      if (beacon(target, body)) return;
      // The browser refused the beacon (no support, or over its budget): a keepalive fetch outlives the page too.
      try {
        void Promise.resolve((opts.fetch ?? globalThis.fetch)(target, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body, keepalive: true })).catch(() => undefined);
      } catch {
        // Nothing more can be done for a page that is leaving.
      }
    };
    for (const e of rest) {
      const bytes = JSON.stringify(e).length + 1;
      if (size + bytes > BEACON_MAX_BYTES) send();
      part.push(e);
      size += bytes;
    }
    send();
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
    flushNow,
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
