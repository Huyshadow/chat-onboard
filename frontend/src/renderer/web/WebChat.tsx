import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { MAX_CHAT_BODY } from '../../shared/limits';
import { SIGNED_OUT, type WebAction, type WebChatSnapshot } from '../../shared/web-chat';
import { createWebChatApi, type WebChatApi } from './api';
import { avatarInitial, statusTone } from '../features/chat/utils/model';

const browserApi = createWebChatApi();
export function WebChat({ api = browserApi, pollMs = 500 }: { api?: WebChatApi; pollMs?: number }) {
  const [snapshot, setSnapshot] = useState<WebChatSnapshot>(SIGNED_OUT);
  const [selected, setSelected] = useState<number | undefined>(1);
  const [user, setUser] = useState('');
  const [server, setServer] = useState('localhost:7001');
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [outage, setOutage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const epoch = useRef(0);
  const sendKey = useRef<{ convId: number; body: string; requestKey: string } | null>(null);
  const apply = useCallback((next: WebChatSnapshot) => {
    setSnapshot(next);
    setSelected((current) => current !== undefined && next.conversations.includes(current) ? current : next.conversations.includes(1) ? 1 : next.conversations[0]);
  }, []);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const started = epoch.current;
      if (!working.current) {
        try {
          const next = await api.snapshot(selected);
          if (alive && started === epoch.current) { apply(next); setOutage(null); }
        } catch (err) {
          if (alive && started === epoch.current) setOutage(err instanceof Error ? err.message : 'Bridge unavailable.');
        }
      }
      if (alive) timer = setTimeout(() => { void poll(); }, pollMs);
    }
    void poll();
    return () => { alive = false; clearTimeout(timer); };
  }, [api, selected, pollMs, apply]);

  async function act(action: WebAction): Promise<boolean> {
    if (working.current) return false;
    working.current = true;
    epoch.current++;
    setBusy(true);
    setError(null);
    try {
      const next = await api.action(action, selected);
      apply(next);
      setOutage(null);
      if (action.type === 'signOut' || action.type === 'configure') { setDraft(''); sendKey.current = null; }
      return true;
    } catch (err) { setError(err instanceof Error ? err.message : 'Chat request failed.'); return false; }
    finally { working.current = false; setBusy(false); }
  }

  async function signIn(event: FormEvent) {
    event.preventDefault();
    await act({ type: 'configure', user: user.trim().toLowerCase(), server: server.trim() });
  }
  async function send(event?: FormEvent) {
    event?.preventDefault();
    if (working.current || selected === undefined || !draft.trim()) return;
    const body = draft.trim();
    if (!sendKey.current || sendKey.current.convId !== selected || sendKey.current.body !== body) sendKey.current = { convId: selected, body, requestKey: crypto.randomUUID() };
    if (await act({ type: 'send', ...sendKey.current })) { setDraft(''); sendKey.current = null; }
  }

  const signedIn = snapshot.user !== null;
  const connection = outage ? 'bridge_unavailable' : snapshot.state;
  const statusText = outage ? 'Bridge unavailable' : snapshot.state === 'off' ? 'Ready to connect' : snapshot.state;
  return (
    <main className="app-main">
      <section aria-label="Chat" className="chat">
        <header className="chat-header">
          {signedIn && <span className="chat-avatar" aria-hidden="true">{avatarInitial(snapshot.user ?? '')}</span>}
          <span className="chat-header-text">
            <strong>{snapshot.user ?? 'Chat Learning'}</strong>
            <span className="chat-meta" data-testid="web-status" data-state={connection}>
              <span className="status-dot" data-tone={outage ? 'bad' : statusTone(snapshot.state)} />
              {statusText}{snapshot.node && ` · ${snapshot.node}`}
            </span>
          </span>
          {signedIn && <button className="btn-ghost" type="button" disabled={busy} onClick={() => void act({ type: 'signOut' })}>Sign out</button>}
        </header>
        {(error || outage) && <p role="alert">{error ?? outage}</p>}
        {!signedIn ? (
          <form className="chat-signin" onSubmit={(event) => void signIn(event)}>
            <h2>Sign in to chat</h2>
            <p className="muted">Chat with the local backend server. It has no passwords, so it only accepts a server on this machine.</p>
            <label>Name<input value={user} onChange={(e) => setUser(e.target.value)} autoComplete="username" placeholder="alice" maxLength={64} required /></label>
            <label>Server<input value={server} onChange={(e) => setServer(e.target.value)} maxLength={64} required /></label>
            <button className="btn-primary" disabled={busy} type="submit">{busy ? 'Connecting…' : 'Sign in'}</button>
          </form>
        ) : (
          <div className="chat-layout">
            <nav aria-label="Conversations">
              <h2 className="chat-nav-title">Messages</h2>
              <ul className="chat-convs">
                {snapshot.conversations.map((id) => (
                  <li key={id}>
                    <button type="button" aria-current={selected === id ? 'true' : undefined}
                      onClick={() => { setSelected(id); setDraft(''); sendKey.current = null; }} disabled={busy}>
                      <span className="chat-avatar" aria-hidden="true">{id}</span>
                      <span className="chat-conv-title">Conversation {id}</span>
                      <span className="chat-meta chat-conv-preview" aria-hidden="true">Group conversation</span>
                    </button>
                  </li>
                ))}
              </ul>
              {snapshot.conversations.length === 0 && (
                <p className="chat-meta">{snapshot.state === 'online' ? 'No conversations yet. The demo uses seeded conversation 1.' : 'Waiting for the server…'}</p>
              )}
              <details className="chat-session-note">
                <summary>About browser sessions</summary>
                <p>Browser sessions are temporary. Unsent messages are lost on sign-out, 30 minutes of inactivity, or bridge shutdown.</p>
              </details>
            </nav>
            <section className="chat-conv" aria-label="Conversation">
              <header className="chat-thread-header">
                <span className="chat-avatar" aria-hidden="true">{selected ?? '#'}</span>
                <div><h3>{selected === undefined ? 'Pick a conversation' : `Conversation ${selected}`}</h3><p className="chat-meta">Group conversation</p></div>
              </header>
              <ol className="chat-messages" role="log" aria-label="Messages" aria-live="polite">
                {snapshot.messages.filter((m) => m.convId === selected).map((m) => (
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
                {snapshot.messages.length === 0 && <li className="chat-pick"><p className="empty">No messages yet. Say hello!</p></li>}
              </ol>
              <div className="chat-dock">
                <form className="chat-composer" onSubmit={(event) => void send(event)}>
                  <textarea aria-label="Message" aria-describedby="chat-composer-hint" value={draft} maxLength={MAX_CHAT_BODY} rows={1}
                    disabled={busy || selected === undefined} placeholder={selected === undefined ? 'Pick a conversation' : 'Write a message…'}
                    onChange={(e) => setDraft(e.target.value)} onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        void send();
                      }
                    }} />
                  <div className="chat-composer-bar">
                    <button type="submit" className="btn-primary chat-send" aria-label="Send" disabled={busy || selected === undefined || !draft.trim()}>
                      <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
                      </svg>
                    </button>
                  </div>
                </form>
                <p id="chat-composer-hint" className="chat-meta chat-hint">Enter to send · Shift+Enter for a new line</p>
              </div>
            </section>
          </div>
        )}
      </section>
    </main>
  );
}
