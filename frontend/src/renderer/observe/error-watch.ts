// The Page's uncaught errors as `error` rows (test harness only: built when observing is on). `window.onerror` and
// `unhandledrejection` each give {type, component: 'renderer', retryable: false, stack_hash}. The hash is of the stack's frames, never of
// the message, so no user text can ride along. A loop that throws every frame is capped per second.
import type { ReactObserver } from '@shared/observe/event';
import { errorFields } from '@shared/observe/counts-hash';

/** The part of `window` this listens on (so a test needs no DOM). */
export interface ErrorTarget {
  addEventListener(type: 'error' | 'unhandledrejection', fn: (e: unknown) => void): void;
  removeEventListener(type: 'error' | 'unhandledrejection', fn: (e: unknown) => void): void;
}

export const ERROR_EVENTS_PER_SEC = 10;

/** Returns the function that stops listening. */
export function watchPageErrors(observe: ReactObserver, target: ErrorTarget, now: () => number = () => globalThis.performance.now()): () => void {
  let windowStart = now();
  let sent = 0;
  const report = (type: string, err: unknown) => {
    try {
      const t = now();
      if (t - windowStart >= 1000) { windowStart = t; sent = 0; }
      if (sent >= ERROR_EVENTS_PER_SEC) return;
      sent += 1;
      observe.emit('error', errorFields(err, { type, component: 'renderer', retryable: false }));
    } catch {
      // Observing must never break what it watches.
    }
  };
  const onError = (e: unknown) => report('window_error', (e as { error?: unknown } | null)?.error);
  const onRejection = (e: unknown) => report('unhandled_rejection', (e as { reason?: unknown } | null)?.reason);
  target.addEventListener('error', onError);
  target.addEventListener('unhandledrejection', onRejection);
  return () => {
    target.removeEventListener('error', onError);
    target.removeEventListener('unhandledrejection', onRejection);
  };
}
