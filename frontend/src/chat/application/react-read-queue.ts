import { REACT_READ_FLUSH_MS, REACT_READ_MAX } from '@shared/limits';

// The REACT_READ queue (spec 6.6 C5 → C6; Zalo's `react_seen`): what the Page has read goes out batched, one frame per 100 ms
// with at most 50 messages, and is sent again after a reconnect until the server has answered it. The READ is already
// written on this device when it is added here (`reaction_seen_rev`), so a resend only transmits: it never plays anything.

export interface ReactReadItem { convId: number; serverId: number; rev: number }

export interface ReactReadQueueDeps {
  /** One REACT_READ frame; false when there is no socket (the items stay queued). */
  send(items: ReactReadItem[]): boolean;
  schedule(fn: () => void, ms: number): () => void;
}

export interface ReactReadQueue {
  /** A READ of this message's reactions up to `rev`; a later rev replaces an earlier one that is still waiting. */
  add(item: ReactReadItem): void;
  /** READ_ACK `react`: these messages are answered (also the ones the server dropped), they are not sent again. */
  answered(items: { convId: number; serverId: number }[]): void;
  /** The socket is up: everything not answered goes again. */
  online(): void;
  offline(): void;
  /** Items not answered yet (queued or sent). */
  readonly pending: number;
}

const keyOf = (convId: number, serverId: number) => `${convId}:${serverId}`;

export function createReactReadQueue(deps: ReactReadQueueDeps): ReactReadQueue {
  // Waiting to go out, and sent but not answered (in order of arrival).
  const waiting = new Map<string, ReactReadItem>();
  const sent = new Map<string, ReactReadItem>();
  let up = false;
  let cancel: (() => void) | null = null;

  function flush(): void {
    cancel = null;
    if (!up || waiting.size === 0) return;
    const batch = [...waiting.values()].slice(0, REACT_READ_MAX);
    if (!deps.send(batch)) return; // no socket after all: online() resends
    for (const i of batch) {
      const k = keyOf(i.convId, i.serverId);
      waiting.delete(k);
      sent.set(k, i);
    }
    // More than 50 waiting: the rest goes in the next frame, one step later.
    arm();
  }

  function arm(): void {
    if (cancel || !up || waiting.size === 0) return;
    cancel = deps.schedule(flush, REACT_READ_FLUSH_MS);
  }

  return {
    add(item) {
      const k = keyOf(item.convId, item.serverId);
      const held = waiting.get(k);
      if (held && held.rev >= item.rev) return;
      // Already on the wire for this rev (not answered yet): it goes again only after a reconnect, never twice for one rev.
      if ((sent.get(k)?.rev ?? 0) >= item.rev) return;
      waiting.set(k, item);
      arm();
    },
    answered(items) {
      for (const i of items) {
        const k = keyOf(i.convId, i.serverId);
        sent.delete(k);
      }
    },
    online() {
      up = true;
      // A reconnect: what was sent but not answered goes again (older than a newer waiting rev: that one wins).
      for (const [k, i] of sent) if (!waiting.has(k)) waiting.set(k, i);
      sent.clear();
      arm();
    },
    offline() {
      up = false;
      cancel?.();
      cancel = null;
    },
    get pending() { return waiting.size + sent.size; },
  };
}
