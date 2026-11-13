import { useRef, useState } from 'react';
import type { DesktopRendererAccess } from '@renderer/features/chat/adapters/desktop/desktop-chat-access';
import { composerHint } from '../utils/attachment-display';
import type { ChatCachePort } from '@renderer/features/chat/application/chat-access';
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
  onError(message: string | null): void;
}

export function Composer({ access, identity, convId, cache, sendBlockedBy, placeholder, onError }: ComposerProps) {
  const [draft, setDraft] = useDraft(cache, identity, convId);
  const [sending, setSending] = useState(false);
  // One idempotency key per draft: a retry of a send that timed out reuses it; editing makes a new one.
  const sendId = useRef<string | null>(null);
  // Same rule for Attach: an attach that timed out may still have been queued, so trying again reuses its id
  // and the chat process answers it as a duplicate instead of sending the file twice.
  const attachId = useRef<string | null>(null);

  async function send() {
    const body = draft.trim();
    if (body === '' || sending || sendBlockedBy) return;
    onError(null);
    setSending(true);
    sendId.current ??= crypto.randomUUID();
    const res = await access.chat.send({ convId, body, requestKey: sendId.current });
    setSending(false);
    if (!res.ok) {
      onError(chatMessageFor(res.error.code));
      return;
    }
    sendId.current = null;
    setDraft('');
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
