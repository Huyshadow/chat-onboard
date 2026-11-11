import type { FormEvent } from 'react';
import { MAX_CHAT_BODY } from '@shared/limits';
import type { ChatViewSnapshot } from '@shared/domain/chat-view';
import type { BrowserAction } from '../features/chat/application/browser-chat';
import { PresenceLabel } from '../features/chat/presentation/components/PresenceLabel';
import { avatarInitial, hueOf } from '../features/chat/presentation/utils/model';

export interface ThreadControls {
  draft: string;
  setDraft(draft: string): void;
  act(action: BrowserAction): Promise<boolean>;
  send(event?: FormEvent): Promise<void>;
}

interface BrowserThreadProps {
  snapshot: ChatViewSnapshot;
  selected: number;
  conversation: { title: string | null; kind: 'direct' | 'group' | null; memberCount: number | null; presence: boolean | undefined };
  busy: boolean;
  controls: ThreadControls;
  onBack(): void;
}

export function BrowserThread({ snapshot, selected, conversation, busy, controls, onBack }: BrowserThreadProps) {
  const { title, kind, memberCount, presence } = conversation;
  const { draft, setDraft, act, send } = controls;
  const messages = snapshot.messages.filter((m) => m.convId === selected);
  return (
    <section className="chat-conv" aria-label="Conversation">
      <header className="chat-thread-header" data-hue={hueOf(selected)} data-kind={kind ?? 'group'}>
        <button type="button" className="chat-back" aria-label="Back to conversations" onClick={onBack}>
          <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 4.5 6.5 10l5.5 5.5" />
          </svg>
        </button>
        <span className="chat-avatar" aria-hidden="true">{title ? avatarInitial(title) : selected}</span>
        <div>
          <h3>{title ?? `Conversation ${selected}`}</h3>
          <p className="chat-meta">
            {kind === 'direct' ? 'Direct message' : memberCount ? `${memberCount} members` : 'Group conversation'}
            {kind === 'direct' && <PresenceLabel online={presence} />}
          </p>
        </div>
      </header>
      <ol className="chat-messages" role="log" aria-label="Messages" aria-live="polite">
        {messages.map((m) => (
          <li key={m.key} className="chat-message" data-testid="web-message" data-state={m.state} data-mine={m.sender === snapshot.user}>
            {m.sender !== snapshot.user && <span className="chat-avatar" aria-hidden="true">{avatarInitial(m.sender)}</span>}
            <div className="chat-bubble">
              <span className={m.sender === snapshot.user && m.state === 'sent' ? 'chat-meta sr-only' : 'chat-meta'}>
                {m.sender === snapshot.user ? 'You' : m.sender}
                {m.state === 'pending' && ' · sending…'}
                {m.state === 'failed' && <span className="chat-failed"> · not sent</span>}
              </span>
              <span className="chat-body">{m.body}</span>
              <time className="chat-time" dateTime={new Date(m.ts).toISOString()}>{new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
              {m.attachment && <small className="chat-meta">Attachment: {m.attachment} (open in desktop)</small>}
              {m.state === 'failed' && (
                <button className="chat-link" type="button" disabled={busy} onClick={() => void act({ type: 'retry', clientMsgId: m.key })}>Retry</button>
              )}
            </div>
          </li>
        ))}
        {messages.length === 0 && <li className="chat-pick"><p className="empty">No messages yet. Say hello!</p></li>}
      </ol>
      <div className="chat-dock">
        <form className="chat-composer" onSubmit={(event) => void send(event)}>
          <textarea aria-label="Message" aria-describedby="chat-composer-hint" value={draft} maxLength={MAX_CHAT_BODY} rows={1}
            disabled={busy} placeholder="Write a message…"
            onChange={(e) => setDraft(e.target.value)} onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send();
              }
            }} />
          <div className="chat-composer-bar">
            <button type="submit" className="btn-primary chat-send" aria-label="Send" disabled={busy || !draft.trim()}>
              <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
              </svg>
            </button>
          </div>
        </form>
        <p id="chat-composer-hint" className="chat-meta chat-hint">Enter to send · Shift+Enter for a new line</p>
      </div>
    </section>
  );
}
