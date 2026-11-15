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
  continued: boolean;
  onlineEpoch: number;
  progress: UploadProgress | undefined;
  actions: RowActions;
  /** A send or retry is in flight: Retry and Discard wait for it. */
  busy?: boolean;
  /** Their name above the bubble: only a group needs it, a direct chat has one other person. */
  showSender?: boolean;
}

const noop = () => {};

export const MessageRow = memo(function MessageRow({ message: m, continued, onlineEpoch, progress, actions, busy = false, showSender = true }: MessageRowProps) {
  return (
    <li className="chat-message" data-testid="chat-message" data-mine={m.mine} data-state={m.state} data-continued={continued} data-hue={m.mine ? undefined : hueOf(m.sender)}>
      {!m.mine && (
        <span className="chat-avatar" aria-hidden="true">
          {avatarInitial(m.sender)}
        </span>
      )}
      <div className="chat-bubble">
        {/* The side of the thread shows who wrote a sent message of yours; screen readers still need the name. */}
        <span className={(m.mine && m.state === 'sent') || (!m.mine && !showSender) ? 'chat-meta chat-sender sr-only' : 'chat-meta chat-sender'}>
          {m.mine ? 'You' : m.sender}
          {m.state === 'pending' && ' · sending…'}
          {m.state === 'uploading' && ' · uploading'}
          {m.state === 'failed' && <span className="chat-failed"> · not sent</span>}
        </span>
        {m.attachment?.kind === 'media' && (
          <AttachmentView attachment={m.attachment.attachment} state={m.state} onlineEpoch={onlineEpoch} progress={progress} onSave={actions.save ?? noop} onLoad={actions.onMediaLoad ?? noop} />
        )}
        {m.attachment?.kind === 'elsewhere' && <small className="chat-meta">Attachment: {m.attachment.name} (open in desktop)</small>}
        {m.body !== '' && <span className="chat-body">{m.body}</span>}
        <time className="chat-time" dateTime={new Date(m.ts).toISOString()}>{new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
        {m.state === 'failed' && m.clientMsgId && (
          <span className="chat-actions">
            <button type="button" className="chat-link" disabled={busy} onClick={() => actions.retry(m.clientMsgId!)}>
              Retry
            </button>
            {actions.discard && (
              <button type="button" className="chat-link" disabled={busy} onClick={() => actions.discard!(m.clientMsgId!)}>
                Discard
              </button>
            )}
          </span>
        )}
      </div>
    </li>
  );
});
