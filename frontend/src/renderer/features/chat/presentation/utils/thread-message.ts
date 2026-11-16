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

export function fromViewMessage(m: ViewMessage): ThreadMessage {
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
      ...(m.seq !== null && m.state === 'sent' && { frameTarget: { convId: m.convId, seq: m.seq } }),
    };
    converted.set(m, t);
  }
  return t;
}

type Reacts = NonNullable<ThreadMessage['reacts']>;
const reacted = new WeakMap<ThreadMessage, { reacts: Reacts; viewer: string; out: ThreadMessage }>();

/**
 * The desktop row with its reacts: the live view the chat process last sent for it (my taps on their way included),
 * else the counts stored with the page. Same inputs give back the same object, so only a row whose reacts changed
 * re-renders.
 */
export function withReacts(t: ThreadMessage, live: Reacts | undefined, stored: ViewMessage['reacts'], viewer: string): ThreadMessage {
  const reacts = live ?? (stored && stored.length > 0 ? storedView(stored) : undefined);
  if (!reacts) return t;
  const hit = reacted.get(t);
  if (hit && hit.viewer === viewer && hit.reacts === reacts) return hit.out;
  const out = { ...t, reacts, viewer };
  reacted.set(t, { reacts, viewer, out });
  return out;
}

const storedViews = new WeakMap<object, Reacts>();
function storedView(rows: NonNullable<ViewMessage['reacts']>): Reacts {
  let v = storedViews.get(rows);
  if (!v) {
    v = { rows, pending: false, failed: false };
    storedViews.set(rows, v);
  }
  return v;
}

/** The browser retries by key. Only your own rows can fail, so a failed row keeps it even before the user is known. */
export function fromChatViewMessage(m: ChatViewMessage, user: string | null): ThreadMessage {
  const mine = user !== null && m.sender === user;
  return {
    key: m.key,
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
