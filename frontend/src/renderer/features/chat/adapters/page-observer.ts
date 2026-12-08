import { createObserver, observeFromSearch, type ReactObserver } from '@shared/observe/event';
import { createHttpSink, type HttpSinkOptions } from '@shared/observe/sink';
import { MAX_PENDING_PER_CHAT } from '@renderer/features/chat/application/send/message-submission';
import { createPerfSampler } from '@renderer/observe/perf-sampler';
import type { PageProbe } from '../ports/page-probe';
import { watchPageErrors, type ErrorTarget } from '@renderer/observe/error-watch';

/**
 * The Page's observer for the reaction lane (react.tap, coalesced, sent, acked, ...) and the page's uncaught errors (`error`). On only when the page URL says `?observe=1` (the
 * test harness; the desktop main process adds it when CHAT_OBSERVE=1), otherwise `observe` is undefined and the lane emits nothing.
 * Events go to the console as one JSON line at debug, the same shape the chat process logs (`chat.react_obs`), so a run reads both,
 * and to the collector over HTTP (batched; `?observe_url=`, default http://127.0.0.1:7090). Observing on also starts the 1 Hz perf
 * sampler and the click rows; off, none of it is built and nothing is fetched.
 */
export interface PageObserver {
  observe: ReactObserver | undefined;
  /** The signed-in account, for `user_hash` and `device_id` (the Page learns it after the observer is built). */
  identity(who: { user: string; device: string } | null): void;
  /** What the sampler reads each second: each owner of a queue registers its own (the lane, the sender). */
  queues: { react?: () => { pending: number; inflight: number }; send?: () => { pending: number; inflight: number } };
  /** Runs `cb` after the next paint; the sender uses it for `ui.send.draw_ms`. */
  afterPaint(cb: () => void): void;
}

const afterPaint = (cb: () => void): void => {
  const raf = (globalThis as { requestAnimationFrame?: (f: () => void) => number }).requestAnimationFrame;
  if (raf) raf(() => { setTimeout(cb, 0); });
  else setTimeout(cb, 0);
};

// The page's URL query (`location` is typed away so the node projects that import this file in tests compile without the DOM lib).
const pageSearch = (): string | undefined => (globalThis as { location?: { search?: string } }).location?.search;

/** Test seams: where `pagehide` is heard (default: the window) and the sink's own (beacon, fetch, timers). */
export interface PageObserverSeams {
  target?: { addEventListener(type: 'pagehide', listener: () => void): void };
  sink?: Partial<HttpSinkOptions>;
  /** Where uncaught errors are heard (default: the window). */
  errors?: ErrorTarget;
  /** The page's probe: told the observer (when observing is on) and each click the sampler sees. */
  probe?: PageProbe;
}

export function createPageObserver(search: string | undefined = pageSearch(), seams: PageObserverSeams = {}): PageObserver {
  const on = observeFromSearch(search);
  let who: { user: string; device: string } | null = null;
  const queues: PageObserver['queues'] = {};
  const http = on && createHttpSink({ ...(on.url && { url: on.url }), warn: (event, fields) => console.warn(event, fields ?? ''), onRefused: (info) => observe?.emit('observe.refused', info), ...seams.sink });
  // A reload or a closed tab ends the page before the 1 s batch timer: what is buffered goes out through the beacon as it hides.
  const hearer = seams.target ?? (typeof (globalThis as { addEventListener?: unknown }).addEventListener === 'function' ? (globalThis as unknown as NonNullable<PageObserverSeams['target']>) : undefined);
  if (http) hearer?.addEventListener('pagehide', () => http.flushNow());
  const observe = on && createObserver({
    who: () => who ?? undefined,
    ...(on.runId && { run_id: on.runId }),
    sink: (ev) => {
      const { event, ...rest } = ev;
      console.debug(JSON.stringify({ ts: new Date().toISOString(), level: 'debug', event: 'chat.react_obs', obs_event: event, proc: 'page', ...rest }));
      http?.push(ev);
    },
  });
  if (observe) {
    seams.probe?.setObserver(observe);
    const errorTarget = seams.errors ?? (typeof (globalThis as { addEventListener?: unknown }).addEventListener === 'function' ? (globalThis as unknown as ErrorTarget) : undefined);
    if (errorTarget) watchPageErrors(observe, errorTarget);
    // Only in a browser page (rAF exists): the unit tests that build an observer run in node and start no sampler.
    if (typeof (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame === 'function') {
      createPerfSampler({
        observe,
        ...(seams.probe && { noteClick: (at: number) => seams.probe!.notePageClick(at) }),
        queues: () => ({
          ...(queues.react && { react_q: queues.react() }),
          ...(queues.send && { send_q: { ...queues.send(), cap: MAX_PENDING_PER_CHAT } }),
        }),
      }).start();
    }
  }
  return { observe, identity: (next) => { who = next; }, queues, afterPaint };
}

/** The Page's reactions with the observer told who is signed in; unchanged when observing is off. */
export function withObserverIdentity<T extends { identity(who: { user: string; device: string } | null): void }>(reacts: T, observer: PageObserver): T {
  if (!observer.observe) return reacts;
  return { ...reacts, identity: (who) => { observer.identity(who); reacts.identity(who); } };
}
