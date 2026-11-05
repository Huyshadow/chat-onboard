import type { AnyEvent, PayloadOf } from '../../../shared/ipc/events';
import type { Logger } from '../../../platform/logger';

export interface EventTarget {
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
}

export interface BroadcastDeps {
  targets(): Iterable<EventTarget>;
  validate: boolean;
  log: Logger;
}

export function createBroadcaster(deps: BroadcastDeps) {
  return function broadcast<E extends AnyEvent>(event: E, payload: PayloadOf<E>): void {
    if (deps.validate && !event.payload.safeParse(payload).success) {
      deps.log.error('ipc.event_invalid', { event: event.name });
      return;
    }
    for (const target of deps.targets()) {
      // A crashed or closing renderer stays in the set until 'closed'; send() on it would throw.
      if (target.isDestroyed()) continue;
      try {
        target.send(event.name, payload);
      } catch (err) {
        deps.log.warn('ipc.event_send_failed', { event: event.name, err });
      }
    }
  };
}

export interface FocusedSenderDeps {
  current(): { readonly webContents: EventTarget & { readonly id: number } } | null | undefined;
  isTrusted(webContentsId: number): boolean;
  validate: boolean;
  log: Logger;
}

/** Sends to the window the user is looking at, not to every window, and only if it is one of ours. */
export function createFocusedSender(deps: FocusedSenderDeps) {
  return createBroadcaster({
    targets: () => {
      const win = deps.current();
      return win && deps.isTrusted(win.webContents.id) ? [win.webContents] : [];
    },
    validate: deps.validate,
    log: deps.log,
  });
}
