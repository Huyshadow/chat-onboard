import { z } from 'zod';

export const AUTH_TIMEOUT_MS = 10_000;

export type AuthErrorCode = 'invalid_credentials' | 'session_ended' | 'device_revoked' | 'rate_limited' | 'bad_request' | 'unavailable';

/** `session_ended` is the one that signs the user out; `unavailable` (network, 5xx) never does. */
export class AuthError extends Error {
  constructor(readonly code: AuthErrorCode) {
    super(`auth ${code}`);
    this.name = 'AuthError';
  }
}

const Wire = z.object({
  access_token: z.string().min(1),
  access_expires_in: z.number().int().positive(),
  refresh_token: z.string().min(1),
  session_expires_in: z.number().int().positive(),
  user: z.object({ id: z.string().min(1), display_name: z.string() }),
});

export interface TokenSet {
  accessToken: string;
  accessExpiresIn: number;
  refreshToken: string;
  sessionExpiresIn: number;
  user: { id: string; displayName: string };
}

export interface LoginRequest { login: string; password: string; deviceId: string; platform: 'web' | 'electron' | 'cli' }

export interface AuthClient {
  login(req: LoginRequest): Promise<TokenSet>;
  refresh(refreshToken: string): Promise<TokenSet>;
  logout(accessToken: string): Promise<void>;
}

const CODES = new Set<string>(['invalid_credentials', 'session_ended', 'device_revoked', 'rate_limited', 'bad_request']);
const BY_STATUS: Record<number, AuthErrorCode> = { 400: 'bad_request', 401: 'session_ended', 403: 'device_revoked', 429: 'rate_limited' };

/** The server's `{"error": code}` wins; without one the status decides. Anything else, 5xx included, is a
 * transient `unavailable`: a client must never treat a broken server as a reason to sign someone out. */
async function failure(res: Response): Promise<AuthError> {
  const body: unknown = await res.json().catch(() => null);
  const code = typeof body === 'object' && body !== null && 'error' in body ? body.error : undefined;
  if (res.status < 500 && typeof code === 'string' && CODES.has(code)) return new AuthError(code as AuthErrorCode);
  return new AuthError(res.status < 500 ? (BY_STATUS[res.status] ?? 'unavailable') : 'unavailable');
}

export function createAuthClient(opts: { baseUrl: string; fetch?: typeof fetch; timeoutMs?: number }): AuthClient {
  const doFetch = opts.fetch ?? fetch;

  async function call(path: string, init: { body?: unknown; bearer?: string }): Promise<Response> {
    const headers = new Headers({ 'content-type': 'application/json' });
    if (init.bearer) headers.set('authorization', `Bearer ${init.bearer}`);
    let res: Response;
    try {
      res = await doFetch(`${opts.baseUrl}${path}`, {
        method: 'POST',
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? AUTH_TIMEOUT_MS),
      });
    } catch {
      throw new AuthError('unavailable');
    }
    if (!res.ok) throw await failure(res);
    return res;
  }

  async function tokens(res: Response): Promise<TokenSet> {
    const parsed = Wire.safeParse(await res.json().catch(() => null));
    if (!parsed.success) throw new AuthError('unavailable');
    const w = parsed.data;
    return {
      accessToken: w.access_token, accessExpiresIn: w.access_expires_in,
      refreshToken: w.refresh_token, sessionExpiresIn: w.session_expires_in,
      user: { id: w.user.id, displayName: w.user.display_name },
    };
  }

  return {
    async login(req) {
      return tokens(await call('/auth/login', { body: { login: req.login, password: req.password, device_id: req.deviceId, platform: req.platform } }));
    },
    async refresh(refreshToken) {
      return tokens(await call('/auth/refresh', { body: { refresh_token: refreshToken } }));
    },
    async logout(accessToken) {
      await call('/auth/logout', { bearer: accessToken });
    },
  };
}
