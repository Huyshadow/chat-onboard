import { useCallback, useEffect, useRef, useState } from 'react';
import { SESSION_ENDED } from '@shared/domain/auth-copy';
import type { ChatViewSnapshot } from '@shared/domain/chat-view';
import type { WebAccount, WebAuthApi } from '@renderer/features/chat/adapters/web/auth-api';
import type { BrowserAction, BrowserChatCoordinator } from '@renderer/features/chat/application/access/browser-chat';

export interface WebSessionInput {
  auth: WebAuthApi;
  coordinator: BrowserChatCoordinator | null;
  /** The page's act: it also clears the draft. Used by signIn / signOut. */
  act(action: BrowserAction): Promise<boolean>;
  snapshot: Pick<ChatViewSnapshot, 'user' | 'notice'>;
}

export interface WebSession {
  account: WebAccount | null;
  /** What the page shows while the session is unsettled; null once signed in or settled signed out. */
  loading: string | null;
  loginError: string | null;
  /** The page's own notice; the caller prefers `snapshot.notice` over it. */
  notice: string | null;
  signingIn: boolean;
  signIn(login: string, password: string): Promise<void>;
  signOut(): Promise<void>;
  /** Stable for one `auth`: the directory is built once with it. */
  endSession(): void;
}

/** Who this browser is signed in as: restored from the cookie on load, started on the Worker, and ended on the page's
 * behalf when the account service says the session is over. */
export function useWebSession({ auth, coordinator, act, snapshot }: WebSessionInput): WebSession {
  const [account, setAccount] = useState<WebAccount | null>(null);
  // True until the bridge has said who this browser is (the refresh cookie survives a reload).
  const [restoring, setRestoring] = useState(true);
  const [restoreNote, setRestoreNote] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const live = useRef<BrowserChatCoordinator | null>(null);
  const ending = useRef(false);

  useEffect(() => {
    live.current = coordinator;
    return () => { live.current = null; };
  }, [coordinator]);

  // The account service ended the session while a directory call was in flight: stop the Worker, drop the cookie, say why.
  // The same ending as a session the Worker reports revoked (the effect below), reached from the directory instead.
  const endSession = useCallback(() => {
    if (ending.current) return;
    ending.current = true;
    void (async () => {
      // An action in flight refuses a second one, so the sign-out waits its turn.
      for (let attempt = 0; attempt < 5; attempt++) {
        if (await live.current?.act({ type: 'signOut' })) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      setAccount(null);
      setNotice(SESSION_ENDED);
      void auth.logout();
      ending.current = false;
    })();
  }, [auth]);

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

  // Signed in as `account` but the Worker has not posted its first snapshot yet: keep the loading state,
  // never flash the login form at someone who is already signed in.
  const signedIn = snapshot.user !== null;
  const loading = !signedIn && (restoring || account) ? (account ? 'Opening chat…' : restoreNote ?? 'Restoring your session…') : null;

  return { account, loading, loginError, notice, signingIn, signIn, signOut, endSession };
}
