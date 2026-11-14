import { memo } from 'react';
import { AttachmentView } from '../AttachmentView';
import type { UploadProgress } from '../../utils/attachment-display';
import type { ThreadMessage } from '../../utils/thread-message';
import { avatarInitial, hueOf } from '../../utils/model';

export interface RowActions {
  retry(clientMsgId: string): void;
  /** Only the desktop can drop a failed message; without it the row offers Retry alone. */
  discard?(clientMsgId: string): void;
  save?(mediaId: string): void;
  onMediaLoad?(): void;
}

export interface MessageRowProps {
  message: ThreadMessage;
  /** The first and last bubble of a run from one sender: the name shows on the first, the avatar on the last. */
  first: boolean;
  last: boolean;
  onlineEpoch: number;
  progress: UploadProgress | undefined;
  actions: RowActions;
  /** A send or retry is in flight: Retry and Discard wait for it. */
  busy?: boolean;
  /** Their name above the bubble: only a group needs it, a direct chat has one other person. */
  showSender?: boolean;
}

const noop = () => {};

export const MessageRow = memo(function MessageRow({ message: m, first, last, onlineEpoch, progress, actions, busy = false, showSender = true }: MessageRowProps) {
  // Screen readers still get the name when it is not drawn: yours, a direct chat's, and the later bubbles of a run.
  const named = !m.mine && showSender && first;
  return (
    <li className="chat-message" data-testid="chat-message" data-mine={m.mine} data-state={m.state} data-first={first} data-last={last} data-hue={m.mine ? undefined : hueOf(m.sender)}>
      {!m.mine && (
        <span className="chat-avatar" aria-hidden="true">
          {avatarInitial(m.sender)}
        </span>
      )}
      <div className="chat-stack">
        <div className="chat-bubble">
          <span className={named ? 'chat-meta chat-sender' : 'chat-meta chat-sender sr-only'}>{m.mine ? 'You' : m.sender}</span>
          {m.attachment?.kind === 'media' && (
            <AttachmentView attachment={m.attachment.attachment} state={m.state} onlineEpoch={onlineEpoch} progress={progress} onSave={actions.save ?? noop} onLoad={actions.onMediaLoad ?? noop} />
          )}
          {m.attachment?.kind === 'elsewhere' && <small className="chat-meta">Attachment: {m.attachment.name} (open in desktop)</small>}
          {m.body !== '' && <span className="chat-body">{m.body}</span>}
          <span className="chat-stamp">
            <time className="chat-time" dateTime={new Date(m.ts).toISOString()}>{new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
            {/* Where a delivery mark goes (step 4); only a message still going out says anything for now. */}
            <span className="chat-status">{m.state === 'pending' ? 'Sending…' : ''}</span>
          </span>
        </div>
        {m.state === 'failed' && m.clientMsgId && (
          <span className="chat-actions">
            <span className="chat-failed">Not sent</span>
            <span aria-hidden="true">·</span>
            <button type="button" className="chat-link" disabled={busy} onClick={() => actions.retry(m.clientMsgId!)}>
              Retry
            </button>
            {actions.discard && (
              <button type="button" className="chat-link chat-discard" disabled={busy} onClick={() => actions.discard!(m.clientMsgId!)}>
                Discard
              </button>
            )}
          </span>
        )}
      </div>
    </li>
  );
});
