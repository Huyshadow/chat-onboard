import { createHash } from 'node:crypto';
import { AuthError, type AuthClient, type TokenSet } from '@chat/adapters/auth/auth-client';
import { createTokenKeeper, type TokenKeeper } from '@chat/application/session/token-keeper';
import { loginFailureCopy, SESSION_ENDED, SIGNED_OUT_LOCALLY } from '@shared/domain/auth-copy';

export const REFRESH_COOKIE = 'deskflow_rt';
export const DEVICE_COOKIE = 'deskflow_device';
const DEVICE_MAX_AGE = 31_536_000;
/** How long a rotated-away refresh cookie keeps working for a second tab; the same 30 s the account service allows. */
const GRACE_MS = 30_000;
const DEVICE_ID = /^web-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface BridgeRequest {
  /** The `deskflow_rt` cookie value, if the browser sent one. */
  refresh: string | null;
  /** The `deskflow_device` cookie value, if the browser sent one. */
  device: string | null;
  body?: unknown;
}

/** What the HTTP layer sends: a status, a JSON body and ready-made `Set-Cookie` values. */
export interface BridgeReply {
  status: number;
  body: unknown;
  cookies: string[];
}

export interface AuthBridge {
  login(req: BridgeRequest): Promise<BridgeReply>;
  /** Who the browser is signed in as, rebuilding the session from the refresh cookie after a bridge restart. */
  session(req: BridgeRequest): Promise<BridgeReply>;
  /** A fresh access token for the page's Worker to put in HELLO. */
  token(req: BridgeRequest): Promise<BridgeReply>;
  logout(req: BridgeRequest): Promise<BridgeReply>;
}

interface Entry {
  keeper: TokenKeeper<TokenSet>;
  /** sha256 of the refresh token the browser should hold now. */
  hash: string;
  /** The session's absolute end: rotation never moves it. */
  endsAt: number;
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const STATUS = { invalid_credentials: 401, session_ended: 401, device_revoked: 403, rate_limited: 429, bad_request: 400 } as const;
const flags = 'HttpOnly; SameSite=Strict; Path=/api';
const setCookie = (name: string, value: string, maxAge: number) => `${name}=${value}; ${flags}; Max-Age=${maxAge}`;
const clearCookie = (name: string) => `${name}=; ${flags}; Max-Age=0`;

function loginBody(body: unknown): { login: string; password: string } | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== 2 || !keys.includes('login') || !keys.includes('password')) return null;
  const { login, password } = body as Record<string, unknown>;
  if (typeof login !== 'string' || typeof password !== 'string') return null;
  if (login.length < 1 || login.length > 64 || password.length < 1 || password.length > 4096) return null;
  return { login, password };
}

/**
 * The browser's token holder (spec 2.2). The browser keeps only an HttpOnly refresh cookie; this keeps each
 * session's token set in memory, keyed by the hash of its refresh token, and hands the page's Worker a fresh
 * access token on request. It knows nothing about HTTP, so every rule below is testable without a socket.
 */
export function createAuthBridge(deps: {
  auth: AuthClient;
  now?: () => number;
  newId?: () => string;
  sleep?: (ms: number) => Promise<void>;
}): AuthBridge {
  const { auth } = deps;
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? (() => crypto.randomUUID());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const live = new Map<string, Entry>();
  const aliases = new Map<string, { entry: Entry; until: number }>();
  const rebuilding = new Map<string, Promise<Entry>>();

  function purge() {
    const t = now();
    for (const [hash, entry] of live) if (entry.endsAt <= t) live.delete(hash);
    for (const [hash, alias] of aliases) if (alias.until <= t || alias.entry.endsAt <= t) aliases.delete(hash);
  }

  function find(refresh: string): Entry | undefined {
    const hash = sha(refresh);
    return live.get(hash) ?? aliases.get(hash)?.entry;
  }

  function register(tokens: TokenSet, previous: string | null): Entry {
    const entry: Entry = {
      keeper: createTokenKeeper({
        auth,
        initial: tokens,
        now,
        // Runs before the rotated access token reaches any caller: from then on the old cookie is only an alias.
        onRotated: (rotated) => {
          const old = entry.hash;
          entry.hash = sha(rotated.refreshToken);
          if (old !== entry.hash) {
            live.delete(old);
            aliases.set(old, { entry, until: now() + GRACE_MS });
            live.set(entry.hash, entry);
          }
        },
      }),
      hash: sha(tokens.refreshToken),
      endsAt: now() + tokens.sessionExpiresIn * 1000,
    };
    live.set(entry.hash, entry);
    if (previous) aliases.set(sha(previous), { entry, until: now() + GRACE_MS });
    return entry;
  }

  /** The session the cookie belongs to; a cookie this process never saw is traded for tokens once, however many tabs ask. */
  function resolve(refresh: string): Promise<Entry> {
    const hit = find(refresh);
    if (hit) return Promise.resolve(hit);
    const key = sha(refresh);
    let pending = rebuilding.get(key);
    if (!pending) {
      pending = auth.refresh(refresh).then((tokens) => register(tokens, refresh)).finally(() => { rebuilding.delete(key); });
      rebuilding.set(key, pending);
    }
    return pending;
  }

  function forget(entry: Entry) {
    for (const [hash, e] of live) if (e === entry) live.delete(hash);
    for (const [hash, alias] of aliases) if (alias.entry === entry) aliases.delete(hash);
  }

  const maxAge = (entry: Entry) => Math.max(1, Math.floor((entry.endsAt - now()) / 1000));
  const current = (entry: Entry) => entry.keeper.current().refreshToken;
  const deviceOf = (req: BridgeRequest) => (req.device !== null && DEVICE_ID.test(req.device) ? req.device : null);
  const clear = () => [clearCookie(REFRESH_COOKIE)];

  /** `session_ended` and friends end the session (and, when the cookie is the cause, clear it); an unreachable account service changes nothing. */
  function failed(err: unknown, cookies: string[]): BridgeReply {
    if (err instanceof AuthError && err.code !== 'unavailable') return { status: STATUS[err.code], body: { error: err.code, message: loginFailureCopy(err.code) }, cookies };
    return { status: 503, body: { error: 'unavailable' }, cookies: [] };
  }

  /** Revoke at the account service: the session is already gone locally, so one retry after a second is all it gets. */
  async function revoke(accessToken: string): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await auth.logout(accessToken);
        return true;
      } catch (err) {
        // The session is already ended there; nothing is left to revoke.
        if (err instanceof AuthError && err.code === 'session_ended') return true;
        if (attempt === 0) await sleep(1000);
      }
    }
    return false;
  }

  /** Ends the session this cookie belongs to; true when the account service confirmed (or had nothing to end). */
  async function signOutCookie(refresh: string): Promise<boolean> {
    let entry: Entry;
    try {
      entry = await resolve(refresh);
    } catch (err) {
      return err instanceof AuthError && err.code !== 'unavailable';
    }
    forget(entry);
    return revoke(entry.keeper.current().accessToken);
  }

  return {
    async login(req) {
      purge();
      const credentials = loginBody(req.body);
      if (!credentials) return { status: 400, body: { error: 'bad_request', message: loginFailureCopy('bad_request') }, cookies: [] };
      // One account per browser: the previous one is signed out before the new one is signed in.
      if (req.refresh) await signOutCookie(req.refresh);
      const device = deviceOf(req) ?? `web-${newId()}`;
      let tokens: TokenSet;
      try {
        tokens = await auth.login({ login: credentials.login, password: credentials.password, deviceId: device, platform: 'web' });
      } catch (err) {
        return failed(err, []);
      }
      register(tokens, null);
      const cookies = [setCookie(REFRESH_COOKIE, tokens.refreshToken, tokens.sessionExpiresIn)];
      if (deviceOf(req) === null) cookies.push(setCookie(DEVICE_COOKIE, device, DEVICE_MAX_AGE));
      return { status: 200, body: { user: tokens.user }, cookies };
    },

    async session(req) {
      purge();
      if (!req.refresh) return { status: 200, body: { user: null }, cookies: [] };
      // The access token names the device it was issued to, and the chat server refuses a HELLO from any other.
      // The Worker takes its device id from here, so a refresh cookie whose device cookie is gone cannot go on.
      const device = deviceOf(req);
      if (device === null) {
        void signOutCookie(req.refresh);
        return { status: 200, body: { user: null, notice: SESSION_ENDED }, cookies: clear() };
      }
      try {
        const entry = await resolve(req.refresh);
        const cookies = current(entry) === req.refresh ? [] : [setCookie(REFRESH_COOKIE, current(entry), maxAge(entry))];
        return { status: 200, body: { user: entry.keeper.current().user, device }, cookies };
      } catch (err) {
        const reply = failed(err, clear());
        // A browser asking who it is gets an answer, not an error: signed out, with the reason when there is one.
        return reply.status === 503 ? reply : { status: 200, body: { user: null, notice: (reply.body as { message: string }).message }, cookies: reply.cookies };
      }
    },

    async token(req) {
      purge();
      if (!req.refresh) return { status: 401, body: { error: 'session_ended', message: SESSION_ENDED }, cookies: [] };
      try {
        const entry = await resolve(req.refresh);
        const accessToken = await entry.keeper.getToken();
        const cookies = current(entry) === req.refresh ? [] : [setCookie(REFRESH_COOKIE, current(entry), maxAge(entry))];
        return { status: 200, body: { accessToken, accessExpiresIn: entry.keeper.current().accessExpiresIn }, cookies };
      } catch (err) {
        return failed(err, clear());
      }
    },

    async logout(req) {
      purge();
      if (!req.refresh) return { status: 200, body: { notice: null }, cookies: clear() };
      // Cookies and the local session go first (inside signOutCookie): a dead account service must not keep this browser signed in.
      const confirmed = await signOutCookie(req.refresh);
      return { status: 200, body: { notice: confirmed ? null : SIGNED_OUT_LOCALLY }, cookies: clear() };
    },
  };
}
