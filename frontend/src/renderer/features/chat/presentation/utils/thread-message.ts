import type { ChatViewMessage } from '@shared/domain/chat-view';
import type { ViewAttachment, ViewMessage } from '@renderer/features/chat/application/history-model';
import { rowKey } from './model';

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
  /** Where a react tap goes: a sent message with a server seq. Absent: no picker on this row. */
  frameTarget?: { convId: number; seq: number };
}

// A memoized MessageRow compares its message by identity, so the same ViewMessage must give back the same object, or
// every upload-progress tick would re-render every row.
const converted = new WeakMap<ViewMessage, ThreadMessage>();

/** `viewer` is the signed-in user: their reacts say "You", and the picker knows which taps are theirs. */
export function fromViewMessage(m: ViewMessage, viewer: string | null = null): ThreadMessage {
  let t = converted.get(m);
  if (!t) {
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
      ...(m.seq !== null && m.state === 'sent' && { frameTarget: { convId: m.convId, seq: m.seq } }),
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
    ...(m.seq !== null && m.state === 'sent' && { frameTarget: { convId: m.convId, seq: m.seq } }),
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
