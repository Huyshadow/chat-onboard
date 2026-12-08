import type { ChatViewMessage } from '@shared/domain/chat-view';
import type { MessageRef } from '@renderer/features/chat/application/reactions/page-reacts';
import type { ViewAttachment, ViewMessage } from '@renderer/features/chat/application/history/history-model';
import { rowKey } from '../shared/model';

/** An attachment drawn in the row, on the desktop and in the browser alike. */
export type ThreadAttachment = { kind: 'media'; attachment: ViewAttachment };

/** One message row as the shared thread components draw it, whichever app it came from. */
export interface ThreadMessage {
  /** React key, stable from pending to sent. */
  key: string;
  /** What Retry and Discard act on; null for others' rows. */
  clientMsgId: string | null;
  mine: boolean;
  /** The server's seq once sent; what the receipts are compared with. */
  seq?: number | null;
  sender: string;
  body: string;
  ts: number;
  state: 'sent' | 'uploading' | 'pending' | 'failed';
  attachment: ThreadAttachment | null;
  /** The message's reacts (multi-react) as this device shows them, and who is looking. */
  reacts?: ChatViewMessage['reacts'];
  viewer?: string | null;
  /**
   * Where a react tap goes: a sent message by its server seq, my own by its client_msg_id as well, and my own pending one by
   * that alone (F7: the tap waits for the message's ACK). Absent: no picker on this row.
   */
  frameTarget?: MessageRef;
}

/** A sent row, or my own pending one with an id, takes reacts (a failed or uploading one has nothing to react to yet). */
function targetOf(convId: number, seq: number | null, clientMsgId: string | null, mine: boolean, state: ThreadMessage['state']): MessageRef | undefined {
  if (seq !== null && state === 'sent') return { convId, seq, clientMsgId, mine };
  // A client_msg_id is decimal milliseconds: the bubble drawn on Send, before the Worker has a row for it, has none.
  if (seq === null && mine && clientMsgId !== null && /^\d{1,20}$/.test(clientMsgId) && state === 'pending') return { convId, seq: null, clientMsgId, mine };
  return undefined;
}

// A memoized MessageRow compares its message by identity, so the same ViewMessage must give back the same object, or
// every upload-progress tick would re-render every row.
const converted = new WeakMap<ViewMessage, ThreadMessage>();

/** `viewer` is the signed-in user: their reacts say "You", and the picker knows which taps are theirs. */
export function fromViewMessage(m: ViewMessage, viewer: string | null = null): ThreadMessage {
  let t = converted.get(m);
  if (!t) {
    const frameTarget = targetOf(m.convId, m.seq, m.clientMsgId, m.mine, m.state);
    t = {
      key: rowKey(m),
      clientMsgId: m.clientMsgId,
      mine: m.mine,
      ...(m.seq !== null && { seq: m.seq }),
      sender: m.sender,
      body: m.body,
      ts: m.ts,
      state: m.state,
      attachment: m.attachment ? { kind: 'media', attachment: m.attachment } : null,
      ...(m.reacts && { reacts: m.reacts, viewer }),
      ...(frameTarget && { frameTarget }),
    };
    converted.set(m, t);
  }
  return t;
}

/**
 * The browser retries by key. Only your own rows can fail, so a failed row keeps it even before the user is known.
 * A send of mine is drawn under its request key: the bubble drawn on Send has no clientMsgId yet, and a new React key
 * when the saved row replaces it would rebuild the row and make it blink.
 */
export function fromChatViewMessage(m: ChatViewMessage, user: string | null): ThreadMessage {
  const mine = user !== null && m.sender === user;
  const frameTarget = targetOf(m.convId, m.seq, mine || m.state === 'failed' ? m.key : null, mine, m.state);
  return {
    key: m.requestKey ?? m.key,
    clientMsgId: mine || m.state === 'failed' ? m.key : null,
    mine,
    ...(m.seq !== null && { seq: m.seq }),
    sender: m.sender,
    body: m.body,
    ts: m.ts,
    state: m.state,
    attachment: m.attachment !== null ? { kind: 'media', attachment: m.attachment } : null,
    ...(m.reacts && { reacts: m.reacts, viewer: user }),
    ...(frameTarget && { frameTarget }),
  };
}

/** Plain data only (what crosses postMessage): equal when every field is, at every depth. */
function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Object.hasOwn(b, k) && sameData((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** `held` while `next` carries the same data: what a context value or a memoized prop goes by is identity, not content. */
export function keepSame<T>(held: T | undefined, next: T): T {
  return held !== undefined && sameData(held, next) ? held : next;
}

/**
 * Every browser snapshot is a structured clone from the chat Worker, so every message is a new object even when only
 * one changed. A memoized MessageRow compares by identity: hand back the previous object where the data is the same,
 * so a react on one message re-renders that row only.
 */
export function keepUnchanged(prev: ReadonlyMap<string, ThreadMessage>, next: readonly ThreadMessage[]): ThreadMessage[] {
  return next.map((m) => {
    const old = prev.get(m.key);
    return old && sameData(old, m) ? old : m;
  });
}
