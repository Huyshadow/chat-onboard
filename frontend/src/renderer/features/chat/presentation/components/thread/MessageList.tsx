import { useMemo, type ReactNode, type RefObject, type UIEventHandler } from 'react';
import type { UploadProgress } from '../../utils/attachment-display';
import type { ChatViewMember, ChatViewReceipts } from '@shared/domain/chat-view';
import type { ThreadMessage } from '../../utils/thread-message';
import { threadItems } from '../../utils/thread-items';
import type { ReceiptLabel } from '../../utils/send-status';
import { MessageRow, type RowActions } from './MessageRow';

export interface MessageListProps {
  messages: readonly ThreadMessage[];
  /** The other members' receipts: Sent, Delivered or Seen beside my last message. Null until known: nothing is said. */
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

export type { ReceiptLabel };

/**
 * What one message of mine shows (G12, R6): Delivered once at least one member's delivered_id reaches it, Seen once
 * at least one member's read_id does; `readers` are those members (a group lists them: "Seen by N"). Never going back is
 * the receipts' own rule (every cursor only goes up), so a later snapshot can only raise the label.
 */
export function receiptTick(serverId: number, members: readonly ChatViewMember[]): { label: ReceiptLabel; readers: string[] } {
  const readers = members.filter((m) => m.readId >= serverId).map((m) => m.userId);
  if (readers.length > 0) return { label: 'Seen', readers };
  return { label: members.some((m) => m.deliveredId >= serverId) ? 'Delivered' : 'Sent', readers };
}

/**
 * Like Zalo PC: only the conversation's last message says how far it got, and only when it is mine and sent (a
 * pending row of mine already shows sending…, a failed one Failed · tap to retry). A reply from someone else answers it anyway.
 */
export function receiptLabel(messages: readonly ThreadMessage[], receipts: ChatViewReceipts | null | undefined): { key: string; label: ReceiptLabel; readers: string[] } | null {
  const last = messages.at(-1);
  if (!last?.mine || last.state !== 'sent' || last.seq == null || !receipts) return null;
  return { key: last.key, ...receiptTick(last.seq, receipts.members) };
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
            readers={status?.key === item.message.key ? status.readers : undefined}
            seenBy={seenBy}
          />
        ),
      )}
    </ol>
  );
}
