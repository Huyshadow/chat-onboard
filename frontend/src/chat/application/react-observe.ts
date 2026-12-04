import { createObserver, type ObserveEvent, type ObserveSwitch, type ReactObserver } from '@shared/observe/event';

export { noopObserver, observeFromEnv, observeFromSearch } from '@shared/observe/event';
export type { ObserveSwitch, ReactObserver } from '@shared/observe/event';

/** The one Logger method the observer uses (a structural type: the application layer does not import the platform's Logger). */
export interface ObserveLog {
  debug(event: string, fields?: Record<string, unknown>): void;
}

export interface ReactObserverOptions {
  log: ObserveLog;
  /** The signed-in user, hashed into `user_hash`; never logged as is. */
  user: () => string | undefined;
  device: string;
  appVersion?: string;
  /** The harness's run (OKR_RUN_ID / ?run_id=). */
  runId?: ObserveSwitch['runId'];
  /** Where each event goes besides the log (the HTTP sink to the collector); the composition root builds it. Never throws into the caller. */
  sink?: (event: ObserveEvent) => void;
}

/**
 * The chat process's observer: each event goes to the Logger at debug as `chat.react_obs`, fields = envelope + event fields. The
 * Logger owns the `event` key of its line, so the observe event's own name (`react.tap`, ...) rides under `obs_event`.
 * Built only when observing is on (session-wiring); `sink` is the collector's HTTP sink, so the same event reaches the log and the live page.
 */
export function createReactObserver(opts: ReactObserverOptions): ReactObserver {
  return createObserver({
    who: () => ({ user: opts.user(), device: opts.device }),
    ...(opts.appVersion && { app_version: opts.appVersion }),
    ...(opts.runId && { run_id: opts.runId }),
    sink: (ev) => {
      const { event, ...rest } = ev;
      opts.log.debug('chat.react_obs', { obs_event: event, ...rest });
      opts.sink?.(ev);
    },
  });
}
