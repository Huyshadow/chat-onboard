import { useRef, useState, type KeyboardEvent } from 'react';
import type { DesktopRendererAccess } from '@renderer/features/chat/adapters/desktop/desktop-chat-access';
import { composerHint } from '../utils/attachment-display';
import type { ChatCachePort } from '@renderer/features/chat/application/chat-access';
import { chatMessageFor } from '../utils/ui-copy';
import { useDraft } from '../hooks/useDraft';
import { MAX_CHAT_BODY } from '@shared/limits';

export interface ComposerProps {
  access: Pick<DesktopRendererAccess, 'chat'>;
  identity: string;
  convId: number;
  cache: ChatCachePort | null;
  sendBlockedBy?: string | undefined;
  placeholder?: string | undefined;
  onError(message: string | null): void;
}

export function Composer({ access, identity, convId, cache, sendBlockedBy, placeholder = 'Write a message…', onError }: ComposerProps) {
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

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  }

  return (
    <>
      <div className="chat-composer">
        <textarea
          aria-label="Message"
          aria-describedby={sendBlockedBy ? `${sendBlockedBy} chat-composer-hint` : 'chat-composer-hint'}
          value={draft}
          maxLength={MAX_CHAT_BODY}
          readOnly={sending}
          disabled={!!sendBlockedBy}
          rows={1}
          onChange={(e) => {
            sendId.current = null;
            setDraft(e.target.value);
          }}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
        />
        <div className="chat-composer-bar">
          <button type="button" className="btn-ghost chat-attach" onClick={() => void attach()} disabled={sending || !!sendBlockedBy} aria-describedby="chat-composer-hint">
            <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20">
              <path d="M14.5 9.5 9 15a3.5 3.5 0 0 1-5-5l6.5-6.5a2.3 2.3 0 0 1 3.3 3.3L7.3 13.2a1.1 1.1 0 0 1-1.6-1.6L11 6.3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
            <span className="sr-only">Attach</span>
          </button>
          <button type="button" className="btn-primary chat-send" onClick={() => void send()} disabled={sending || !!sendBlockedBy || draft.trim() === ''} aria-label="Send">
            <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10 15.5v-11M5 9.5l5-5 5 5" />
            </svg>
          </button>
        </div>
      </div>
      <p id="chat-composer-hint" className="chat-meta chat-hint">
        {composerHint(draft)}
      </p>
    </>
  );
}
