import { useRef, useState } from 'react';
import type { DesktopRendererAccess } from '@renderer/features/chat/adapters/desktop/desktop-chat-access';
import { composerHint } from '../utils/attachment-display';
import type { ChatCachePort } from '@renderer/features/chat/application/chat-access';
import type { LocalSends } from '@renderer/features/chat/application/conversation';
import { chatMessageFor } from '../utils/ui-copy';
import { useDraft } from '../hooks/useDraft';
import { ComposerView } from './thread/ComposerView';

export interface ComposerProps {
  access: Pick<DesktopRendererAccess, 'chat'>;
  identity: string;
  convId: number;
  cache: ChatCachePort | null;
  sendBlockedBy?: string | undefined;
  placeholder?: string | undefined;
  /** Draws a text send in the thread at once, before the chat process has saved it. */
  local?: LocalSends | undefined;
  onError(message: string | null): void;
}

export function Composer({ access, identity, convId, cache, sendBlockedBy, placeholder, local, onError }: ComposerProps) {
  const [draft, setDraft] = useDraft(cache, identity, convId);
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const [sending, setSending] = useState(false);
  // One clientMsgId per draft: a retry of a send that timed out repeats it; editing gets a new one.
  const sendId = useRef<string | null>(null);
  // Same rule for Attach: an attach that timed out may still have been queued, so trying again reuses its id
  // and the chat process answers it as a duplicate instead of sending the file twice.
  const attachId = useRef<string | null>(null);

  async function send() {
    const typed = draft;
    const body = typed.trim();
    if (body === '' || sending || sendBlockedBy) return;
    onError(null);
    setSending(true);
    // As Zalo PC builds the row with its client id before it draws it: the id first, then draw, save and SEND at once.
    // Waiting for the save would add it, the changed event and a page read to every send.
    if (sendId.current === null) {
      const minted = await access.chat.newId();
      if (!minted.ok) {
        setSending(false);
        onError(chatMessageFor(minted.error.code));
        return;
      }
      sendId.current = minted.data.clientMsgId;
    }
    const clientMsgId = sendId.current;
    local?.sending(clientMsgId, body);
    // Past the await React renders the empty box later; the ref says it now, for the answer that may come first.
    if (latestDraft.current === typed) {
      setDraft('');
      latestDraft.current = '';
    }
    const res = await access.chat.send({ convId, body, clientMsgId });
    setSending(false);
    if (!res.ok) {
      local?.refused(clientMsgId);
      // The text comes back unless something new was typed meanwhile; then Send again is a new message.
      if (latestDraft.current === '') {
        setDraft(typed);
        sendId.current = clientMsgId;
      }
      onError(chatMessageFor(res.error.code));
      return;
    }
    // The chat process restarted after it minted the id: the text went under the id it answers with.
    if (res.data.clientMsgId !== clientMsgId) {
      local?.refused(clientMsgId);
      local?.sending(res.data.clientMsgId, body);
    }
    if (sendId.current === clientMsgId) sendId.current = null;
  }

  // The draft goes along as the caption, so "type a line, then Attach" sends one message, not two.
  async function attach() {
    if (sending || sendBlockedBy) return;
    onError(null);
    setSending(true);
    const caption = draft.trim();
    attachId.current ??= crypto.randomUUID();
    const res = await access.chat.attach({ convId, requestKey: attachId.current, ...(caption && { caption }) });
    setSending(false);
    if (!res.ok) {
      onError(chatMessageFor(res.error.code));
      return;
    }
    attachId.current = null;
    if (res.data.queued) {
      sendId.current = null;
      setDraft('');
    }
  }

  return (
    <ComposerView
      draft={draft}
      onDraftChange={(next) => {
        sendId.current = null;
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
