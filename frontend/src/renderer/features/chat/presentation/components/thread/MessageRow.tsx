import { memo } from 'react';
import { AttachmentView } from '../AttachmentView';
import { FramePicker, ReactChip } from '../FramePicker';
import type { UploadProgress } from '../../utils/attachment-display';
import type { ThreadMessage } from '../../utils/thread-message';
import { avatarInitial, hueOf } from '../../utils/model';

export interface RowActions {
  retry(clientMsgId: string): void;
  /** Drops a failed message; without it the row offers Retry alone. */
  discard?(clientMsgId: string): void;
  /** The desktop saves through a dialog; the browser downloads, so it also needs the name. */
  save?(mediaId: string, name: string): void;
  /** Where media loads from; the desktop's `media://` when absent. */
  mediaUrl?(mediaId: string): string | null;
  /** The save button's text; "Save as…" when absent. */
  saveLabel?: string;
  onMediaLoad?(): void;
  /** One tap of a react on a sent message; without it the row offers no picker. */
  react?(convId: number, seq: number, reactId: string): void;
  /** Removes all of my reacts on a sent message. */
  clearReacts?(convId: number, seq: number): void;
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
            <AttachmentView attachment={m.attachment.attachment} state={m.state} onlineEpoch={onlineEpoch} progress={progress} onSave={(mediaId) => actions.save?.(mediaId, m.attachment!.attachment.name)} onLoad={actions.onMediaLoad ?? noop} urlFor={actions.mediaUrl} saveLabel={actions.saveLabel} />
          )}
          {m.body !== '' && <span className="chat-body">{m.body}</span>}
          <span className="chat-stamp">
            <time className="chat-time" dateTime={new Date(m.ts).toISOString()}>{new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
            {/* Where a delivery mark goes (step 4); only a message still going out says anything for now. */}
            <span className="chat-status">{m.state === 'pending' ? 'Sending…' : ''}</span>
            {m.notSaved && <span className="chat-failed"> · not saved on this device</span>}
          </span>
          {m.reacts && <ReactChip reacts={m.reacts} viewer={m.viewer ?? null} />}
          {m.frameTarget && actions.react && (
            <FramePicker disabled={busy} mine={m.reacts?.rows.some((r) => r.userId === m.viewer) ?? false}
              onTap={(reactId) => actions.react!(m.frameTarget!.convId, m.frameTarget!.seq, reactId)}
              onClear={() => actions.clearReacts?.(m.frameTarget!.convId, m.frameTarget!.seq)} />
          )}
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
