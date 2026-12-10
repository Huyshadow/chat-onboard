import { memo, useEffect, useState } from 'react';
import { AttachmentView } from '../../attachments/AttachmentView';
import { FramePicker } from '../../reactions/components/FramePicker';
import { ReactChip, type ReactFlash } from '../../reactions/components/ReactChip';
import type { UploadProgress } from '../../shared/attachment-display';
import type { MessageRef } from '@renderer/features/chat/application/reactions/page-reacts';
import type { ThreadMessage } from './thread-message';
import { avatarInitial, clockTime, hueOf } from '../../shared/model';
import { bubbleStatus } from '../status/send-status';
import { usePageProbe } from '../../shared/page-probe-context';
import type { ReceiptLabel } from '../status/send-status';
import { pointerMotion } from './pointer-motion';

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
  /** One tap of a react (by its key) on a message; without it the row offers no picker. */
  react?(target: MessageRef, reactKey: string, effect?: 'big'): void;
  /** Removes my reacts on the message: that react only, or all of them without one. */
  clearReacts?(target: MessageRef, reactKey?: string): void;
  /** My message's pill was seen and its unplayed tap played through `rev` (spec 5.6). */
  markReactionPlayed?(convId: number, seq: number, rev: number): void;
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
  /** How far my last message got: only that row gets one. */
  receipt?: ReceiptLabel | undefined;
  /** Whose avatar says Seen: the other person of a direct chat; a group has no one name, so it gets a person icon. */
  seenBy?: string | null;
  /** The members whose read_id reaches my last message: a group says "Seen by N" with their names (G12). */
  readers?: readonly string[] | undefined;
}

const noop = () => {};

type TickState = 'Sending' | ReceiptLabel;
const TICK_TEXT: Record<TickState, string> = { Sending: 'Sending…', Sent: 'Sent', Delivered: 'Delivered', Seen: 'Seen' };

/**
 * Messenger's column beside my bubbles: a clock while sending, a ringed check once sent, a filled one once
 * delivered, and the reader's tiny avatar once seen. Every row of mine keeps the column so the bubbles line up.
 */
function MessageTick({ state, seenBy, readers }: { state: TickState | undefined; seenBy: string | null | undefined; readers?: readonly string[] | undefined }) {
  // A group (no one name to show): who saw it. A direct chat keeps the plain word and the avatar.
  const text = state === 'Seen' && !seenBy && readers && readers.length > 0 ? `Seen by ${readers.length}: ${readers.join(', ')}` : state && TICK_TEXT[state];
  return (
    <span className="chat-tick" data-tick={state} data-receipt={state === 'Sending' ? undefined : state} {...(state === 'Seen' && !seenBy && readers && readers.length > 0 && { 'data-seen-count': readers.length })} title={text}>
      {state === 'Seen' && seenBy ? (
        <span className="chat-tick-avatar" data-hue={hueOf(seenBy)} aria-hidden="true">{avatarInitial(seenBy)}</span>
      ) : state === 'Seen' ? (
        <svg viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="7" /><circle className="chat-tick-person" cx="7" cy="5.2" r="2.2" /><path className="chat-tick-person" d="M2.8 11.6a4.6 4.6 0 0 1 8.4 0Z" /></svg>
      ) : state === 'Sending' ? (
        <svg className="chat-tick-clock" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="6.25" /><path d="M7 3.8V7l2.2 1.4" /></svg>
      ) : state ? (
        <svg viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="6.25" /><path d="M4.3 7.2l1.9 1.9 3.6-3.8" /></svg>
      ) : null}
      {state && <span className="sr-only">{text}</span>}
    </span>
  );
}

export const MessageRow = memo(function MessageRow({ message: m, first, last, onlineEpoch, progress, actions, busy = false, showSender = true, receipt, seenBy, readers }: MessageRowProps) {
  const probe = usePageProbe();
  // Screen readers still get the name when it is not drawn: yours, a direct chat's, and the later bubbles of a run.
  const named = !m.mine && showSender && first;
  const status = bubbleStatus({ status: m.state }, receipt ?? null);
  // My last tap from the picker, played on the pill; a new nonce is a new play.
  const [flash, setFlash] = useState<ReactFlash | null>(null);
  // Another member long-pressed my message and its big play started: the bubble pops and glows until the glow ends.
  const [spotlit, setSpotlit] = useState(false);
  // A0 → A1: hovering the bubble, a right-click or a double-click on it asks the picker to open (Esc or a press outside closes it).
  const [openAsk, setOpenAsk] = useState(0);
  const askPicker = m.frameTarget && actions.react ? () => setOpenAsk((n) => n + 1) : undefined;
  // A hover opens the bar only when the pointer moved onto the bubble, not when the bubble slid under a still pointer (pointer-motion.ts).
  useEffect(() => pointerMotion.install(), []);
  return (
    <li className="chat-message" data-testid="chat-message" data-mine={m.mine} data-state={m.state} data-first={first} data-last={last} data-hue={m.mine ? undefined : hueOf(m.sender)}>
      {!m.mine && (
        <span className="chat-avatar" aria-hidden="true">
          {avatarInitial(m.sender)}
        </span>
      )}
      <div className="chat-stack">
        <div className="chat-bubble" data-spotlight={spotlit || undefined}
          onPointerEnter={askPicker && ((e) => { if (e.pointerType !== 'touch' && pointerMotion.movedOnto(e)) askPicker(); })}
          onContextMenu={askPicker && ((e) => { e.preventDefault(); askPicker(); })}
          onDoubleClick={askPicker}
          onAnimationEnd={(e) => { if (e.target === e.currentTarget && e.animationName === 'chat-spot-halo') setSpotlit(false); }}>
          <span className={named ? 'chat-meta chat-sender' : 'chat-meta chat-sender sr-only'}>{m.mine ? 'You' : m.sender}</span>
          {m.attachment?.kind === 'media' && (
            <AttachmentView attachment={m.attachment.attachment} state={m.state} onlineEpoch={onlineEpoch} progress={progress} onSave={(mediaId) => actions.save?.(mediaId, m.attachment!.attachment.name)} onLoad={actions.onMediaLoad ?? noop} urlFor={actions.mediaUrl} saveLabel={actions.saveLabel} />
          )}
          {m.body !== '' && <span className="chat-body">{m.body}</span>}
          <span className="chat-stamp">
            <time className="chat-time" dateTime={new Date(m.ts).toISOString()}>{clockTime(m.ts)}</time>
          </span>
          {m.reacts && (
            <ReactChip reacts={m.reacts} viewer={m.viewer ?? null} sender={m.sender} flash={flash} onSpotlight={() => setSpotlit(true)}
              onEffectPlay={m.frameTarget && probe?.observer() ? (e) => probe.effectPlay({ convId: m.frameTarget!.convId, msgId: m.frameTarget!.seq, ...e }) : undefined}
              onClear={m.frameTarget && actions.react && actions.clearReacts ? (reactKey) => actions.clearReacts!(m.frameTarget!, reactKey) : undefined}
              onUnplayedSeen={m.frameTarget?.seq != null && actions.markReactionPlayed ? (rev) => actions.markReactionPlayed!(m.frameTarget!.convId, m.frameTarget!.seq!, rev) : undefined} />
          )}
          {m.frameTarget && actions.react && (
            <FramePicker disabled={busy} mine={m.reacts?.rows.some((r) => r.userId === m.viewer) ?? false}
              myKey={m.reacts?.rows.filter((r) => r.userId === m.viewer).sort((a, b) => b.count - a.count)[0]?.reactKey}
              onTap={(reactKey, effect) => actions.react!(m.frameTarget!, reactKey, effect)}
              onClear={() => actions.clearReacts?.(m.frameTarget!)}
              openSignal={openAsk}
              onPlayed={(reactKey, size) => setFlash((f) => ({ reactKey, size, nonce: (f?.nonce ?? 0) + 1 }))} />
          )}
        </div>
        {status === 'failed' && m.clientMsgId && (
          <span className="chat-actions">
            <button type="button" className="chat-link chat-retry" disabled={busy} onClick={() => actions.retry(m.clientMsgId!)}>
              Failed · tap to retry
            </button>
            {actions.discard && (
              <button type="button" className="chat-link chat-discard" disabled={busy} onClick={() => actions.discard!(m.clientMsgId!)}>
                Discard
              </button>
            )}
          </span>
        )}
      </div>
      {m.mine && <MessageTick state={status === 'sending' ? 'Sending' : status === 'failed' ? undefined : receipt} seenBy={seenBy} readers={readers} />}
    </li>
  );
});
