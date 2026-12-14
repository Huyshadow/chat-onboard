import { useRef, useState } from 'react';
import type { DesktopRendererAccess, DesktopSendResult } from '@renderer/features/chat/ports/desktop-access';
import type { PageMessage } from '@renderer/features/chat/application/send/message-submission';
import { composerHint } from '../shared/attachment-display';
import type { LocalSends } from '@renderer/features/chat/application/history/conversation';
import { chatMessageFor } from '../shared/ui-copy';
import { toastFor, type Toast } from '../thread/status/send-status';
import { useDraft } from './useDraft';
import { ComposerView } from './ComposerView';

export interface ComposerProps {
  access: Pick<DesktopRendererAccess, 'chat' | 'sender' | 'drafts'>;
  convId: number;
  sendBlockedBy?: string | undefined;
  placeholder?: string | undefined;
  /** Draws a text send in the thread at once, before the chat process has saved it. */
  local?: LocalSends | undefined;
  onError(message: string | null): void;
  /** The toast for a send the Page refused (R5): "Sending too fast". Without it the refusal shows as an error. */
  onToast?: ((toast: Toast) => void) | undefined;
}

type Handed = PageMessage<never>;

export function Composer({ access, convId, sendBlockedBy, placeholder, local, onError, onToast }: ComposerProps) {
  const [draft, setDraft, draftSend] = useDraft(access.drafts, convId);
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const [sending, setSending] = useState(false);
  // A hand-over the chat process did not confirm (a timeout may still have gone through): Send again with the same
  // text reuses its client_msg_id, so the engine answers with the row it has. Editing the text drops it.
  const unconfirmed = useRef<Handed | null>(null);
  // Same rule for Attach: an attach that timed out may still have been queued, so trying again reuses its id
  // and the chat process answers it as a duplicate instead of sending the file twice.
  const attachId = useRef<{ clientMsgId: string; ts: number } | null>(null);

  // R5: the Page refused before minting an id. The text stays in the box; the chat shows the toast.
  function refused() {
    const toast = toastFor({ type: 'sendRefused', convId, reason: 'too_fast' });
    if (toast && onToast) onToast(toast);
    else onError(chatMessageFor('E_SEND_TOO_FAST'));
  }

  // Not gated on an earlier send: the Page mints ids in the order Send is pressed (v1/2), so a burst queues in order.
  async function send() {
    const typed = draft;
    const body = typed.trim();
    if (body === '' || sendBlockedBy) return;
    onError(null);
    // Gate 4: the text is saved as the draft before the box empties, so a crash before the message row commits brings it
    // back. Not awaited: the access holds the hand-over until this save committed, the draw does not wait. The row's
    // commit drops the draft (DAL); the emptied box is never saved.
    void draftSend.persist(typed);
    const again = unconfirmed.current?.convId === convId && unconfirmed.current.body === body ? unconfirmed.current : null;
    unconfirmed.current = null;
    let key: string;
    let done: Promise<{ message: Handed; result: DesktopSendResult }>;
    if (again) {
      key = again.key;
      done = access.sender.resend(again).then((result) => ({ message: again, result }));
    } else {
      const submitted = access.sender.submit({ convId, body });
      // R5: refused before an id is minted. No bubble; the text stays in the box.
      if (!submitted.ok) {
        refused();
        return;
      }
      key = submitted.key;
      done = submitted.done;
    }
    // Draw first and empty the box, as the save and the SEND start (proposal, send flow: draw, save and SEND at
    // once). Before ENGINE_READY the bubble is drawn and the message held without an id.
    local?.sending(key, body);
    draftSend.empty();
    latestDraft.current = '';
    const outcome = await done.catch(() => null);
    if (!outcome || !outcome.result.ok) {
      local?.refused(key);
      // The text comes back unless something new was typed meanwhile; then Send again is a new message.
      if (latestDraft.current === '') {
        setDraft(typed);
        if (outcome) unconfirmed.current = outcome.message;
      }
      onError(chatMessageFor(outcome && !outcome.result.ok ? outcome.result.error.code : 'E_CHAT_UNAVAILABLE'));
      return;
    }
    local?.saved(key, outcome.message.clientMsgId);
  }

  // The draft goes along as the caption, so "type a line, then Attach" sends one message, not two.
  async function attach() {
    if (sending || sendBlockedBy) return;
    onError(null);
    if (!attachId.current) {
      const reserved = access.sender.reserve(convId);
      if (!reserved.ok) {
        if (reserved.reason === 'too_fast') refused();
        else onError(chatMessageFor('E_CHAT_UNAVAILABLE'));
        return;
      }
      attachId.current = { clientMsgId: reserved.clientMsgId, ts: reserved.ts };
    }
    setSending(true);
    const caption = draft.trim();
    const res = await access.chat.attach({ convId, ...attachId.current, ...(caption && { caption }) });
    setSending(false);
    if (!res.ok) {
      onError(chatMessageFor(res.error.code));
      return;
    }
    attachId.current = null;
    if (res.data.queued) {
      unconfirmed.current = null;
      setDraft('');
    }
  }

  return (
    <ComposerView
      draft={draft}
      onDraftChange={(next) => {
        unconfirmed.current = null;
        setDraft(next);
      }}
      onSend={() => void send()}
      onAttach={() => void attach()}
      busy={sending}
      blockedBy={sendBlockedBy}
      placeholder={placeholder}
      hint={composerHint(draft)}
    />
  );
}
