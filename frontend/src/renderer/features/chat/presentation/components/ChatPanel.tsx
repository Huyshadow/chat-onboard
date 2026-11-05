import { useState, type FormEvent } from 'react';
import type { ChatStatus } from '../../../../../shared/ipc/channels/chat';
import type { DesktopRendererAccess } from '../../adapters/desktop/desktop-chat-access';
import { ChatBody } from './ChatBody';
import { BLOCKED_STATES, chatMessageFor, chatStateCopy, resetMessageFor, RESET_CONFIRM, type BlockedState } from '../../utils/ui-copy';
import { avatarInitial, describeStatus, identityOf, statusTone } from '../../utils/model';
import { useChatCache } from '../../hooks/useChatCache';
import { useChatStatus } from '../../hooks/useChatStatus';

export function ChatPanel({ visible = true, access }: { visible?: boolean; access: DesktopRendererAccess }) {
  const [status, setStatus] = useChatStatus(access);
  const [error, setError] = useState<string | null>(null);
  const cache = useChatCache(access);

  async function signOut() {
    const identity = status ? identityOf(status) : null;
    const res = await access.chat.configure(null);
    if (res.ok) {
      setStatus(res.data);
      if (identity) await cache?.clearIdentity(identity);
    } else setError(chatMessageFor(res.error.code));
  }

  async function tryAgain() {
    if (!status?.user || !status.server) return;
    setError(null);
    const res = await access.chat.configure({ user: status.user, server: status.server });
    if (res.ok) setStatus(res.data);
    else setError(chatMessageFor(res.error.code));
  }

  if (!status) return <p>Loading…</p>;
  const identity = identityOf(status);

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
    <section aria-label="Chat" className="chat">
      {status.state === 'off' || !identity ? (
        <SignIn access={access} onSignedIn={setStatus} />
      ) : (
        <>
          <header className="chat-header">
            <span className="chat-avatar" aria-hidden="true">
              {avatarInitial(status.user ?? '')}
            </span>
            <span className="chat-header-text" data-testid="chat-status" data-state={status.state}>
              <strong>{status.user}</strong>
                <span className="chat-meta">
                  <span className="status-dot" data-tone={statusTone(status.state)} /> {describeStatus(status)}
                  {status.pending > 0 && ` · ${status.pending} unsent`}
                </span>
            </span>
            {status.state === 'unavailable' && (
              <button type="button" className="btn-ghost" onClick={() => void tryAgain()}>
                Try again
              </button>
            )}
            <button type="button" className="btn-ghost" onClick={() => void signOut()}>
              Sign out
            </button>
          </header>
          <ChatBody access={access} identity={identity} cache={cache} visible={visible} />
        </>
      )}
      {error && <p role="alert">{error}</p>}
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

function SignIn({ access, onSignedIn }: { access: DesktopRendererAccess; onSignedIn(status: ChatStatus): void }) {
  const [user, setUser] = useState('');
  const [server, setServer] = useState('localhost:7001');
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const res = await access.chat.configure({ user: user.trim().toLowerCase(), server: server.trim() });
    if (res.ok) onSignedIn(res.data);
    else setError(chatMessageFor(res.error.code));
  }

  return (
    <form className="chat-signin" onSubmit={(e) => void submit(e)}>
      <h2>Sign in to chat</h2>
      <p className="muted">Chat with the local backend server. It has no passwords, so it only accepts a server on this machine.</p>
      <label>
        Name <input value={user} onChange={(e) => setUser(e.target.value)} placeholder="bob" maxLength={64} required />
      </label>
      <label>
        Server <input value={server} onChange={(e) => setServer(e.target.value)} maxLength={64} required />
      </label>
      <button type="submit" className="btn-primary">
        Sign in
      </button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
