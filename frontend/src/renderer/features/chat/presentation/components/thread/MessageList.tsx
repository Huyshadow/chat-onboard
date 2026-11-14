import { useMemo, type ReactNode, type RefObject, type UIEventHandler } from 'react';
import type { UploadProgress } from '../../utils/attachment-display';
import type { ThreadMessage } from '../../utils/thread-message';
import { threadItems } from '../../utils/thread-items';
import { MessageRow, type RowActions } from './MessageRow';

export interface MessageListProps {
  messages: readonly ThreadMessage[];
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

export function MessageList({ messages, actions, showSenders, busy = false, onlineEpoch = 0, progress, emptyText, extra, listRef, onScroll }: MessageListProps) {
  // Messages arrive ascending (seq order, pending after); the day label is read against the clock when the list changes.
  const items = useMemo(() => threadItems(messages), [messages]);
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
          />
        ),
      )}
    </ol>
  );
}
