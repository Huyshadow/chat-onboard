import type { ReactNode, RefObject, UIEventHandler } from 'react';
import type { UploadProgress } from '../../utils/attachment-display';
import type { ThreadMessage } from '../../utils/thread-message';
import { continuesGroup } from '../../utils/model';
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
  return (
    <ol className="chat-messages" role="log" aria-label="Messages" ref={listRef} onScroll={onScroll}>
      {extra}
      {messages.length === 0 && emptyText && (
        <li className="chat-pick">
          <p className="empty">{emptyText}</p>
        </li>
      )}
      {messages.map((m, i) => (
        <MessageRow
          key={m.key}
          message={m}
          continued={continuesGroup(messages, i)}
          // Only an attachment uses the epoch; a row without one must not re-render on every reconnect.
          onlineEpoch={m.attachment?.kind === 'media' ? onlineEpoch : 0}
          progress={m.clientMsgId ? progress?.get(m.clientMsgId) : undefined}
          actions={actions}
          busy={busy}
          showSender={showSenders}
        />
      ))}
    </ol>
  );
}
