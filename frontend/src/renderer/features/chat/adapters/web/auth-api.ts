import { loginFailureCopy, SIGN_IN_UNAVAILABLE, SIGNED_OUT_LOCALLY } from '@shared/domain/auth-copy';

export interface WebAccount { id: string; displayName: string }

/** The page's side of the bridge's account calls. The refresh cookie is HttpOnly: nothing here can read a token. */
export interface WebAuthApi {
  /** Who the browser is signed in as, restored from the cookie. Rejects when the bridge or account service cannot be reached. */
  session(): Promise<{ user: WebAccount | null; notice: string | null }>;
  /** Rejects with the copy to show (wrong password, rate limited, unavailable). */
  login(login: string, password: string): Promise<WebAccount>;
  /** Ends the session; resolves with a notice when the account service could not be told. */
  logout(): Promise<{ notice: string | null }>;
}

const isAccount = (value: unknown): value is WebAccount =>
  typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'string' && 'displayName' in value && typeof value.displayName === 'string';

export function createWebAuthApi(doFetch: typeof fetch = fetch): WebAuthApi {
  async function call(path: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
    let res: Response;
    try {
      res = await doFetch(`/api/auth/${path}`, { cache: 'no-store', ...init });
    } catch {
      throw new Error(SIGN_IN_UNAVAILABLE);
    }
    return { status: res.status, body: await res.json().catch(() => null) };
  }
  const post = (path: string, body: unknown) => call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const field = (body: unknown, key: string): unknown => (typeof body === 'object' && body !== null ? (body as Record<string, unknown>)[key] : undefined);

  return {
    async session() {
      const { status, body } = await call('session', { method: 'GET' });
      if (status !== 200) throw new Error(SIGN_IN_UNAVAILABLE);
      const user = field(body, 'user');
      const notice = field(body, 'notice');
      return { user: isAccount(user) ? user : null, notice: typeof notice === 'string' ? notice : null };
    },
    async login(login, password) {
      const { status, body } = await post('login', { login, password });
      const user = field(body, 'user');
      if (status === 200 && isAccount(user)) return user;
      const message = field(body, 'message');
      throw new Error(typeof message === 'string' ? message : loginFailureCopy('unavailable'));
    },
    async logout() {
      // The bridge itself unreachable: its cookie and session survive, which the person should hear.
      const { status, body } = await post('logout', {}).catch(() => ({ status: 0, body: null }));
      const notice = field(body, 'notice');
      return { notice: typeof notice === 'string' ? notice : status === 200 ? null : SIGNED_OUT_LOCALLY };
    },
  };
}
