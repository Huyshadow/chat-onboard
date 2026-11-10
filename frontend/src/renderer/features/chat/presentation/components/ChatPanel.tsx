import { useState } from 'react';
import type { ChatStatus } from '@shared/ipc/channels/chat';
import type { DesktopRendererAccess } from '@renderer/features/chat/adapters/desktop/desktop-chat-access';
import { loginFailureCopy, SESSION_ENDED } from '@shared/domain/auth-copy';
import { ChatBody } from './ChatBody';
import { LoginForm } from './LoginForm';
import { BLOCKED_STATES, chatMessageFor, chatStateCopy, resetMessageFor, RESET_CONFIRM, type BlockedState } from '../utils/ui-copy';
import { avatarInitial, describeStatus, identityOf, statusTone } from '../utils/model';
import { useChatCache } from '../hooks/useChatCache';
import { useChatStatus } from '../hooks/useChatStatus';
import { LoadingState } from './LoadingState';

export function ChatPanel({ visible = true, access }: { visible?: boolean; access: DesktopRendererAccess }) {
  const [status, setStatus] = useChatStatus(access);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const cache = useChatCache(access);

  async function refresh() {
    const res = await access.chat.status();
    if (res.ok) setStatus(res.data);
    else setError(chatMessageFor(res.error.code));
  }

  async function signOut() {
    const identity = status ? identityOf(status) : null;
    const res = await access.chat.logout();
    if (res.ok) {
      setNotice(res.data.notice);
      await refresh();
      if (identity) await cache?.clearIdentity(identity);
    } else setError(chatMessageFor(res.error.code));
  }

  async function tryAgain() {
    setError(null);
    const res = await access.chat.tryAgain();
    if (res.ok) setStatus(res.data);
    else setError(chatMessageFor(res.error.code));
  }

  async function signIn(login: string, password: string) {
    setError(null);
    setNotice(null);
    setBusy(true);
    const res = await access.chat.login({ login, password });
    setBusy(false);
    if (!res.ok) setError(chatMessageFor(res.error.code));
    else if (!res.data.ok) setError(loginFailureCopy(res.data.code));
    else await refresh();
  }

  if (!status) return <section aria-label="Chat" className="chat"><LoadingState label="Opening chat…" rows={3} /></section>;
  const identity = identityOf(status);
  const loggedOut = status.state === 'off' || status.state === 'signedOut' || !identity;

  if (isBlocked(status.state)) {
    const state = status.state;
    return (
      <section aria-label="Chat" className="chat">
        <div className="chat-signin" data-testid="chat-status" data-state={state}>
          <p>{chatStateCopy(state)}</p>
          {state !== 'db_newer' && (
            <button type="button" className="btn-primary" onClick={() => void tryAgain()}>
              Try again
            </button>
          )}
          {(state === 'key_lost' || state === 'db_failed') && <ResetChatData access={access} onReset={setStatus} />}
          <button type="button" className="btn-ghost" onClick={() => void signOut()}>
            Sign out
          </button>
          {error && <p role="alert">{error}</p>}
        </div>
      </section>
    );
  }

  return (
    <section aria-label="Chat" className="chat chat-rail">
      {loggedOut ? (
        <LoginForm busy={busy} error={error} notice={status.state === 'signedOut' ? SESSION_ENDED : notice} onSubmit={(login, password) => void signIn(login, password)} />
      ) : (
        <>
          <header className="chat-header">
            <span className="chat-account" data-testid="chat-status" data-state={status.state} title={describeStatus(status)}>
              <span className="chat-avatar" aria-hidden="true">
                {avatarInitial(status.user ?? '')}
              </span>
              <span className="status-dot" data-tone={statusTone(status.state)} aria-hidden="true" />
              {/* The dot is the sighted reading; the words are for screen readers and the banner below. */}
              <span className="sr-only">
                <strong>{status.user}</strong> {describeStatus(status)}
                {status.pending > 0 && ` · ${status.pending} unsent`}
              </span>
            </span>
            <span className="chat-rail-title" aria-hidden="true">
              Messages
            </span>
            <button type="button" className="chat-rail-btn chat-rail-end" aria-label="Sign out" title="Sign out" onClick={() => void signOut()}>
              <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="M8 4H5.5A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8M12 6.5 15.5 10 12 13.5M15.5 10H8" />
              </svg>
            </button>
          </header>
          <ChatBody access={access} identity={identity} cache={cache} visible={visible} />
        </>
      )}
      {!loggedOut && status.state !== 'online' && (
        <div className="chat-banner" data-tone={statusTone(status.state)}>
          <span aria-hidden="true">{describeStatus(status)}</span>
          {status.state === 'unavailable' && (
            <button type="button" className="btn-ghost" onClick={() => void tryAgain()}>
              Try again
            </button>
          )}
        </div>
      )}
      {error && !loggedOut && <p role="alert">{error}</p>}
    </section>
  );
}

function isBlocked(state: ChatStatus['state']): state is BlockedState {
  return (BLOCKED_STATES as readonly string[]).includes(state);
}

function ResetChatData({ access, onReset }: { access: DesktopRendererAccess; onReset(status: ChatStatus): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  async function reset() {
    if (busy) return;
    setBusy(true);
    setError(null);
    const res = await access.chat.resetData();
    setBusy(false);
    if (res.ok) onReset(res.data);
    else setError(resetMessageFor(res.error.code));
  }

  return (
    <>
      {confirming ? (
        <>
          <p>{RESET_CONFIRM}</p>
          <button type="button" className="btn-primary" disabled={busy} onClick={() => void reset()}>
            Confirm
          </button>
          <button type="button" className="btn-ghost" disabled={busy} onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </>
      ) : (
        <button type="button" className="btn-primary" onClick={() => setConfirming(true)}>
          Reset chat data
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
