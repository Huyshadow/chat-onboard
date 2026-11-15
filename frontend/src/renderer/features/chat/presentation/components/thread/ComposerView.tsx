import type { FormEvent, KeyboardEvent } from 'react';
import { MAX_CHAT_BODY } from '@shared/limits';

export interface ComposerViewProps {
  draft: string;
  onDraftChange(draft: string): void;
  onSend(): void;
  /** No prop, no Attach button (the browser can't attach yet). */
  onAttach?(): void;
  /** A send or attach is in flight: the draft stays readable but not editable, and the buttons wait. */
  busy: boolean;
  /** The id of the element saying why sending is blocked; the textarea and buttons are disabled. */
  blockedBy?: string | undefined;
  placeholder?: string | undefined;
  hint?: string;
}

export function ComposerView({ draft, onDraftChange, onSend, onAttach, busy, blockedBy, placeholder = 'Write a message…', hint = 'Enter to send · Shift+Enter for a new line' }: ComposerViewProps) {
  function onSubmit(event: FormEvent) {
    event.preventDefault();
    onSend();
  }

  // Enter during IME composition (Vietnamese input) only confirms the word; it must not send.
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      onSend();
    }
  }

  return (
    <>
      <form className="chat-composer" onSubmit={onSubmit}>
        <textarea
          aria-label="Message"
          aria-describedby={blockedBy ? `${blockedBy} chat-composer-hint` : 'chat-composer-hint'}
          value={draft}
          maxLength={MAX_CHAT_BODY}
          readOnly={busy}
          disabled={!!blockedBy}
          rows={1}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
        />
        <div className="chat-composer-bar">
          {onAttach && (
            <button type="button" className="btn-ghost chat-attach" onClick={onAttach} disabled={busy || !!blockedBy} aria-describedby="chat-composer-hint">
              <svg aria-hidden="true" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="m21 11.5-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9" />
              </svg>
              <span className="sr-only">Attach</span>
            </button>
          )}
          <button type="submit" className="btn-primary chat-send" disabled={busy || !!blockedBy || draft.trim() === ''} aria-label="Send">
            <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
              <path d="M3.4 20.4 21 12 3.4 3.6a.6.6 0 0 0-.8.7L4.6 11H13a1 1 0 0 1 0 2H4.6l-2 6.7a.6.6 0 0 0 .8.7z" />
            </svg>
          </button>
        </div>
      </form>
      <p id="chat-composer-hint" className="chat-meta chat-hint">
        {hint}
      </p>
    </>
  );
}
