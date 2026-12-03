import { useEffect, useState } from 'react';
import type { ChatStatus } from '@shared/ipc/channels/chat';
import type { DesktopRendererAccess } from '@renderer/features/chat/adapters/desktop/desktop-chat-access';
import { loginFailureCopy, SESSION_ENDED } from '@shared/domain/auth-copy';
import { ChatBody } from './ChatBody';
import { ChatShell } from './ChatShell';
import { BLOCKED_STATES, chatMessageFor, chatStateCopy, chatStateScreen, resetMessageFor, RESET_CONFIRM, type BlockedState } from '../utils/ui-copy';
import { ErrorScreen } from './ErrorScreen';
import { describeStatus, identityOf, statusTone } from '../utils/model';
import { useChatCache } from '../hooks/useChatCache';
import { useChatStatus } from '../hooks/useChatStatus';
import { LoadingState } from './LoadingState';
import type { ThemeChoice } from './ThemeMenu';

export function ChatPanel({ visible = true, access }: { visible?: boolean; access: DesktopRendererAccess }) {
  const [status, setStatus] = useChatStatus(access);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const cache = useChatCache(access);
  const [theme, setTheme] = useState<ThemeChoice>('system');
  const [themeError, setThemeError] = useState<string | null>(null);
  const [unread, setUnread] = useState(0);

  // The theme lives in settings.json; main applies it with nativeTheme, which also flips prefers-color-scheme here.
  useEffect(() => {
    let alive = true;
    void access.settings.get().then((res) => {
      if (alive && res.ok) setTheme(res.data.settings.appearance.theme);
    });
    const off = access.settings.onChanged((view) => setTheme(view.settings.appearance.theme));
    return () => {
      alive = false;
      off();
    };
  }, [access]);

  // A failed save keeps the old selection: the choice is only shown once settings say it is stored.
  async function changeTheme(next: ThemeChoice) {
    setThemeError(null);
    const res = await access.settings.update({ appearance: { theme: next } });
    if (res.ok) setTheme(res.data.settings.appearance.theme);
    else setThemeError(THEME_NOT_SAVED);
  }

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
        <ErrorScreen testId="chat-status" code={state} message={chatStateCopy(state)} error={error} {...chatStateScreen(state)}>
          {state !== 'db_newer' && (
            <button type="button" className="btn-primary" onClick={() => void tryAgain()}>
              Try again
            </button>
          )}
          {(state === 'key_lost' || state === 'db_failed') && <ResetChatData access={access} onReset={setStatus} />}
          <button type="button" className="btn-ghost" onClick={() => void signOut()}>
            Sign out
          </button>
        </ErrorScreen>
      </section>
    );
  }

  return (
    <ChatShell
      platform="desktop"
      rail
      statusTestId="chat-status"
      device={status.device}
      user={status.user}
      displayName={null}
      signedIn={!loggedOut}
      loading={null}
      statusState={status.state}
      tone={statusTone(status.state)}
      statusText={describeStatus(status)}
      pending={status.pending}
      unread={loggedOut ? 0 : unread}
      notice={status.state === 'signedOut' ? SESSION_ENDED : notice}
      error={error}
      busy={busy}
      banner={
        status.state === 'online'
          ? null
          : {
              text: describeStatus(status),
              tone: statusTone(status.state),
              action: status.state === 'unavailable' ? { label: 'Try again', onClick: () => void tryAgain() } : undefined,
            }
      }
      onSignIn={(login, password) => void signIn(login, password)}
      onSignOut={() => void signOut()}
      theme={theme}
      onThemeChange={(next) => void changeTheme(next)}
      themeError={themeError}
    >
      {identity && <ChatBody access={access} identity={identity} cache={cache} visible={visible} connection={status.state} onUnreadChange={setUnread} />}
    </ChatShell>
  );
}

const THEME_NOT_SAVED = 'The theme could not be saved.';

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
        <div className="error-confirm">
          <p>{RESET_CONFIRM}</p>
          <button type="button" className="btn-danger" disabled={busy} onClick={() => void reset()}>
            Confirm
          </button>
          <button type="button" className="btn-ghost" disabled={busy} onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </div>
      ) : (
        <button type="button" className="btn-danger-ghost" onClick={() => setConfirming(true)}>
          Reset chat data
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
