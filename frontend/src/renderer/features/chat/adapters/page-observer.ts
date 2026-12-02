import { createObserver, observeFromSearch, type ReactObserver } from '@shared/observe/event';

/**
 * The Page's observer for the reaction lane (react.tap, coalesced, sent, acked). On only when the page URL says `?observe=1` (the
 * test harness; the desktop main process adds it when CHAT_OBSERVE=1), otherwise `observe` is undefined and the lane emits nothing.
 * Events go to the console as one JSON line at debug, the same shape the chat process logs (`chat.react_obs`), so a run reads both.
 */
export interface PageObserver {
  observe: ReactObserver | undefined;
  /** The signed-in account, for `user_hash` and `device_id` (the Page learns it after the observer is built). */
  identity(who: { user: string; device: string } | null): void;
}

export function createPageObserver(search: string | undefined = globalThis.location?.search): PageObserver {
  const on = observeFromSearch(search);
  let who: { user: string; device: string } | null = null;
  const observe = on && createObserver({
    who: () => who ?? undefined,
    ...(on.runId && { run_id: on.runId }),
    sink: ({ event, ...rest }) => console.debug(JSON.stringify({ ts: new Date().toISOString(), level: 'debug', event: 'chat.react_obs', obs_event: event, proc: 'page', ...rest })),
  });
  return { observe, identity: (next) => { who = next; } };
}

/** The Page's reactions with the observer told who is signed in; unchanged when observing is off. */
export function withObserverIdentity<T extends { identity(who: { user: string; device: string } | null): void }>(reacts: T, observer: PageObserver): T {
  if (!observer.observe) return reacts;
  return { ...reacts, identity: (who) => { observer.identity(who); reacts.identity(who); } };
}
