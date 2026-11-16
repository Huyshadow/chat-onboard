import { useMemo, type ReactNode, type RefObject, type UIEventHandler } from 'react';
import type { UploadProgress } from '../../utils/attachment-display';
import type { ChatViewReceipts } from '@shared/domain/chat-view';
import type { ThreadMessage } from '../../utils/thread-message';
import { threadItems } from '../../utils/thread-items';
import { MessageRow, type RowActions } from './MessageRow';

export interface MessageListProps {
  messages: readonly ThreadMessage[];
  /** The others' receipts: Sent, Delivered or Seen beside my last message. Null until known: nothing is said. */
  receipts?: ChatViewReceipts | null;
  /** The other person of a direct chat: their avatar says Seen. */
  seenBy?: string | null;
  actions: RowActions;
  /** Their names above the bubbles: a group needs them, a direct chat has one other person. */
  showSenders: boolean;
  busy?: boolean;
  onlineEpoch?: number;
  progress?: ReadonlyMap<string, UploadProgress>;
  /** Shown when there are no messages; without it the list stays empty. */
  emptyText?: string;
  /** Rendered first inside the list (the desktop's load-older row). */
  extra?: ReactNode;
  listRef?: RefObject<HTMLOListElement | null>;
  onScroll?: UIEventHandler<HTMLOListElement>;
}

export type ReceiptLabel = 'Sent' | 'Delivered' | 'Seen';

/**
 * Like Zalo PC: only the conversation's last message says how far it got, and only when it is mine and sent (a
 * pending row of mine already shows Sending, a failed one Not sent). A reply from someone else answers it anyway.
 */
export function receiptLabel(messages: readonly ThreadMessage[], receipts: ChatViewReceipts | null | undefined): { key: string; label: ReceiptLabel } | null {
  const last = messages.at(-1);
  if (!last?.mine || last.state !== 'sent' || last.seq == null || !receipts) return null;
  const label = receipts.readSeq >= last.seq ? 'Seen' : receipts.deliveredSeq >= last.seq ? 'Delivered' : 'Sent';
  return { key: last.key, label };
}

export function MessageList({ messages, receipts, seenBy, actions, showSenders, busy = false, onlineEpoch = 0, progress, emptyText, extra, listRef, onScroll }: MessageListProps) {
  // Messages arrive ascending (seq order, pending after); the day label is read against the clock when the list changes.
  const items = useMemo(() => threadItems(messages), [messages]);
  const status = receiptLabel(messages, receipts);
  return (
    <ol className="chat-messages" role="log" aria-label="Messages" ref={listRef} onScroll={onScroll}>
      {extra}
      {messages.length === 0 && emptyText && (
        <li className="chat-pick">
          <p className="empty">{emptyText}</p>
        </li>
      )}
      {items.map((item, i) =>
        item.kind === 'day' ? (
          <li key={`day-${i}-${item.key}`} className="chat-day" role="separator" aria-label={item.label}>
            {item.label}
          </li>
        ) : (
          <MessageRow
            key={item.message.key}
            message={item.message}
            first={item.first}
            last={item.last}
            // Only an attachment uses the epoch; a row without one must not re-render on every reconnect.
            onlineEpoch={item.message.attachment?.kind === 'media' ? onlineEpoch : 0}
            progress={item.message.clientMsgId ? progress?.get(item.message.clientMsgId) : undefined}
            actions={actions}
            busy={busy}
            showSender={showSenders}
            receipt={status?.key === item.message.key ? status.label : undefined}
            seenBy={seenBy}
          />
        ),
      )}
    </ol>
  );
}
