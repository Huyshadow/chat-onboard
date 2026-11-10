import { useEffect, useState, type FormEvent } from 'react';
import { MAX_CHAT_BODY } from '@shared/limits';
import { SESSION_ENDED } from '@shared/domain/auth-copy';
import { SIGNED_OUT } from '@shared/web-chat';
import type { WebAccount, WebAuthApi } from '../features/chat/adapters/web/auth-api';
import type { BrowserChatAccess } from '../features/chat/application/chat-access';
import { createBrowserChatCoordinator, type BrowserAction, type BrowserChatCoordinator, type BrowserChatView } from '../features/chat/application/browser-chat';
import { LoadingState } from '../features/chat/presentation/components/LoadingState';
import { LoginForm } from '../features/chat/presentation/components/LoginForm';
import { avatarInitial, statusTone } from '../features/chat/presentation/utils/model';

const INITIAL_VIEW: BrowserChatView = { snapshot: SIGNED_OUT, selected: 1, error: null, outage: null, busy: false };

export function WebChat({ access, auth, pollMs = 500 }: { access: BrowserChatAccess; auth: WebAuthApi; pollMs?: number }) {
  const [view, setView] = useState<BrowserChatView>(INITIAL_VIEW);
  const [coordinator, setCoordinator] = useState<BrowserChatCoordinator | null>(null);
  const [draft, setDraft] = useState('');
  const [account, setAccount] = useState<WebAccount | null>(null);
  // True until the bridge has said who this browser is (the refresh cookie survives a reload).
  const [restoring, setRestoring] = useState(true);
  const [restoreNote, setRestoreNote] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { snapshot, selected, error, outage, busy } = view;

  useEffect(() => {
    const next = createBrowserChatCoordinator({ access, signedOut: SIGNED_OUT, publish: setView, newRequestKey: () => crypto.randomUUID() });
    setCoordinator(next);
    return () => {
      next.dispose();
      setCoordinator(null);
    };
  }, [access]);

  // A reload keeps the HttpOnly cookie: ask the bridge who we are and, if signed in, start the Worker for that account.
  // The bridge or account service being down is retried, never treated as signed out.
  useEffect(() => {
    if (!coordinator) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function restore() {
      try {
        const result = await auth.session();
        if (!alive) return;
        if (result.user) {
          setAccount(result.user);
          await coordinator!.act({ type: 'configure', user: result.user.id });
        } else setNotice(result.notice);
        if (alive) { setRestoring(false); setRestoreNote(null); }
      } catch {
        if (!alive) return;
        setRestoreNote('Reconnecting…');
        timer = setTimeout(() => { void restore(); }, 2000);
      }
    }
    void restore();
    return () => { alive = false; clearTimeout(timer); };
  }, [coordinator, auth]);

  // The account service ended the session while the page was open (revoked, disabled, expired): drop the cookie too.
  useEffect(() => {
    if (snapshot.user === null && snapshot.notice === SESSION_ENDED) {
      setAccount(null);
      void auth.logout();
    }
  }, [snapshot.user, snapshot.notice, auth]);

  // The loop restarts when the selection changes, so a newly picked conversation is fetched at once.
  useEffect(() => {
    if (!coordinator) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await coordinator!.poll();
      if (alive) timer = setTimeout(() => { void poll(); }, pollMs);
    }
    void poll();
    return () => { alive = false; clearTimeout(timer); };
  }, [coordinator, selected, pollMs]);

  async function act(action: BrowserAction): Promise<boolean> {
    if (!coordinator) return false;
    const accepted = await coordinator.act(action);
    if (accepted && (action.type === 'signOut' || action.type === 'configure')) setDraft('');
    return accepted;
  }

  async function signIn(login: string, password: string) {
    setLoginError(null);
    setNotice(null);
    setSigningIn(true);
    try {
      const who = await auth.login(login, password);
      setAccount(who);
      if (!(await act({ type: 'configure', user: who.id }))) setAccount(null);
    } catch (err) {
      setAccount(null);
      setLoginError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setSigningIn(false);
    }
  }
  async function signOut() {
    if (!(await act({ type: 'signOut' }))) return;
    setAccount(null);
    setNotice((await auth.logout()).notice);
  }
  async function send(event?: FormEvent) {
    event?.preventDefault();
    if (busy || selected === undefined || !draft.trim()) return;
    if (await act({ type: 'send', body: draft.trim() })) setDraft('');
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
            <strong>{account?.displayName ?? snapshot.user ?? 'Chat Learning'}</strong>
            <span className="chat-meta" data-testid="web-status" data-state={connection}>
              <span className="status-dot" data-tone={outage ? 'bad' : statusTone(snapshot.state)} />
              {statusText}{snapshot.node && ` · ${snapshot.node}`}
            </span>
          </span>
          {signedIn && <button className="btn-ghost" type="button" disabled={busy} onClick={() => void signOut()}>Sign out</button>}
        </header>
        {(error || outage) && <p role="alert">{error ?? outage}</p>}
        {!signedIn ? (
          // Signed in as `account` but the Worker has not posted its first snapshot yet: keep the loading state,
          // never flash the login form at someone who is already signed in.
          restoring || account ? <LoadingState label={account ? 'Opening chat…' : restoreNote ?? 'Restoring your session…'} rows={3} />
            : <LoginForm busy={busy || signingIn} error={loginError} notice={snapshot.notice ?? notice} onSubmit={(login, password) => void signIn(login, password)} />
        ) : (
          <div className="chat-layout">
            <nav aria-label="Conversations">
              <h2 className="chat-nav-title">Messages</h2>
              <ul className="chat-convs">
                {snapshot.conversations.map((id) => (
                  <li key={id}>
                    <button type="button" aria-current={selected === id ? 'true' : undefined}
                      onClick={() => { coordinator?.selectConversation(id); setDraft(''); }} disabled={busy}>
                      <span className="chat-avatar" aria-hidden="true">{id}</span>
                      <span className="chat-conv-title">Conversation {id}</span>
                      <span className="chat-meta chat-conv-preview" aria-hidden="true">Group conversation</span>
                    </button>
                  </li>
                ))}
              </ul>
              {snapshot.conversations.length === 0 && (
                snapshot.state === 'online'
                  ? <p className="chat-meta">No conversations yet. The demo uses seeded conversation 1.</p>
                  : <LoadingState label={snapshot.state === 'offline' ? 'Offline. Reconnecting…' : 'Connecting to the server…'} rows={3} />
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
