import { SIGNED_OUT_LOCALLY } from '@shared/domain/auth-copy';
import { codeOf, NoSession, type AuthPort, type AuthTokens, type AuthUser, type CreateTokenKeeper, type SessionStore, type StoredSession, type TokenKeeperPort } from './desktop-auth-ports';

export type DesktopUser = AuthUser;

export interface DesktopAuth {
  /** Opens the remembered session at startup. null: nothing remembered, or it is over (the login screen shows). */
  restore(): Promise<{ user: DesktopUser } | null>;
  /** The password is used for this one call and not kept. `deviceId` is the device the chat worker will say HELLO with. Rejects with the auth client's `AuthError`. */
  login(login: string, password: string, deviceId: string): Promise<{ user: DesktopUser }>;
  /** Forgets the session on this device first, then tells the server (one retry). */
  logout(): Promise<{ notice: string | null }>;
  /** A valid access token for the chat worker; rejects `session_ended` when there is no session or it is over. */
  getToken(): Promise<string>;
}

/** Main-process owner of the account session: one live token set, persisted (encrypted) on every rotation. */
export function createDesktopAuth(opts: {
  auth: AuthPort;
  store: SessionStore;
  createKeeper: CreateTokenKeeper;
  now?: () => number;
  logoutRetryMs?: number;
}): DesktopAuth {
  const { auth, store, createKeeper } = opts;
  const now = opts.now ?? Date.now;
  let keeper: TokenKeeperPort | null = null;

  const stored = (t: AuthTokens): StoredSession => ({ refreshToken: t.refreshToken, sessionExpiresAt: now() + t.sessionExpiresIn * 1000, user: t.user });

  /** A store that cannot save (no keyring) costs the "remember me", not the session: sign-in and refreshes go on. */
  async function persist(t: AuthTokens) {
    try {
      await store.save(stored(t));
    } catch {
      // Not remembered across restarts; the in-memory session is unaffected.
    }
  }

  function adopt(initial: AuthTokens) {
    keeper = createKeeper({ auth, initial, now, onRotated: persist });
  }

  async function end(): Promise<AuthTokens | null> {
    const held = keeper?.current() ?? null;
    keeper = null;
    await store.clear();
    return held;
  }

  return {
    async restore() {
      const saved = await store.load();
      if (!saved) return null;
      if (saved.sessionExpiresAt <= now()) {
        await store.clear();
        return null;
      }
      try {
        const tokens = await auth.refresh(saved.refreshToken);
        adopt(tokens);
        await persist(tokens);
        return { user: tokens.user };
      } catch (err) {
        if (codeOf(err) === 'session_ended') {
          await store.clear();
          return null;
        }
        // Offline start: keep the remembered token, open with the history on disk, and refresh at the first getToken.
        adopt({ accessToken: '', accessExpiresIn: 0, refreshToken: saved.refreshToken, sessionExpiresIn: Math.max(1, Math.floor((saved.sessionExpiresAt - now()) / 1000)), user: saved.user });
        return { user: saved.user };
      }
    },
    async login(login, password, deviceId) {
      if (keeper) await this.logout();
      const tokens = await auth.login({ login, password, deviceId, platform: 'electron' });
      adopt(tokens);
      await persist(tokens);
      return { user: tokens.user };
    },
    async logout() {
      const held = await end();
      if (!held) return { notice: null };
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await auth.logout(held.accessToken);
          return { notice: null };
        } catch (err) {
          if (codeOf(err) === 'session_ended') return { notice: null };
          if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, opts.logoutRetryMs ?? 1000));
        }
      }
      return { notice: SIGNED_OUT_LOCALLY };
    },
    async getToken() {
      if (!keeper) throw new NoSession();
      try {
        return await keeper.getToken();
      } catch (err) {
        if (codeOf(err) === 'session_ended') await end();
        throw err;
      }
    },
  };
}
