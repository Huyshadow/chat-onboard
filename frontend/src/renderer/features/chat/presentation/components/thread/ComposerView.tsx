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
              <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20">
                <path d="M14.5 9.5 9 15a3.5 3.5 0 0 1-5-5l6.5-6.5a2.3 2.3 0 0 1 3.3 3.3L7.3 13.2a1.1 1.1 0 0 1-1.6-1.6L11 6.3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
              <span className="sr-only">Attach</span>
            </button>
          )}
          <button type="submit" className="btn-primary chat-send" disabled={busy || !!blockedBy || draft.trim() === ''} aria-label="Send">
            <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10 15.5v-11M5 9.5l5-5 5 5" />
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
