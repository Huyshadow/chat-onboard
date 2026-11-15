import type { ChatViewMessage } from '@shared/domain/chat-view';
import type { ViewAttachment, ViewMessage } from '@renderer/features/chat/application/history-model';
import { rowKey } from './model';

/** A desktop attachment is drawn in the row; the browser only names it, since it can't open media yet. */
export type ThreadAttachment = { kind: 'media'; attachment: ViewAttachment } | { kind: 'elsewhere'; name: string };

/** One message row as the shared thread components draw it, whichever app it came from. */
export interface ThreadMessage {
  /** React key, stable from pending to sent. */
  key: string;
  /** What Retry and Discard act on; null for others' rows. */
  clientMsgId: string | null;
  mine: boolean;
  sender: string;
  body: string;
  ts: number;
  state: 'sent' | 'uploading' | 'pending' | 'failed';
  attachment: ThreadAttachment | null;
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
      sender: m.sender,
      body: m.body,
      ts: m.ts,
      state: m.state,
      attachment: m.attachment ? { kind: 'media', attachment: m.attachment } : null,
    };
    converted.set(m, t);
  }
  return t;
}

/** The browser retries by key. Only your own rows can fail, so a failed row keeps it even before the user is known. */
export function fromChatViewMessage(m: ChatViewMessage, user: string | null): ThreadMessage {
  const mine = user !== null && m.sender === user;
  return {
    key: m.key,
    clientMsgId: mine || m.state === 'failed' ? m.key : null,
    mine,
    sender: m.sender,
    body: m.body,
    ts: m.ts,
    state: m.state,
    attachment: m.attachment !== null ? { kind: 'elsewhere', name: m.attachment.name } : null,
  };
}
