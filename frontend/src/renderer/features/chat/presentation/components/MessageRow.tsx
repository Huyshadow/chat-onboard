import { memo } from 'react';
import { AttachmentView } from './AttachmentView';
import type { UploadProgress } from '../utils/attachment-display';
import type { ViewMessage } from '@renderer/features/chat/application/history-model';
import { avatarInitial, hueOf } from '../utils/model';

export interface RowActions {
  retry(clientMsgId: string): void;
  discard(clientMsgId: string): void;
  save(mediaId: string): void;
  onMediaLoad(): void;
}

export interface MessageRowProps {
  message: ViewMessage;
  continued: boolean;
  onlineEpoch: number;
  progress: UploadProgress | undefined;
  actions: RowActions;
  /** Their name above the bubble: only a group needs it, a direct chat has one other person. */
  showSender?: boolean;
}

export const MessageRow = memo(function MessageRow({ message: m, continued, onlineEpoch, progress, actions, showSender = true }: MessageRowProps) {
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
        {m.attachment && (
          <AttachmentView attachment={m.attachment} state={m.state} onlineEpoch={onlineEpoch} progress={progress} onSave={actions.save} onLoad={actions.onMediaLoad} />
        )}
        {m.body !== '' && <span className="chat-body">{m.body}</span>}
        <time className="chat-time" dateTime={new Date(m.ts).toISOString()}>{new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
        {m.state === 'failed' && m.clientMsgId && (
          <span className="chat-actions">
            <button type="button" className="chat-link" onClick={() => actions.retry(m.clientMsgId!)}>
              Retry
            </button>
            <button type="button" className="chat-link" onClick={() => actions.discard(m.clientMsgId!)}>
              Discard
            </button>
          </span>
        )}
      </div>
    </li>
  );
});
