import type { Page } from '@playwright/test';
import { parseServerList } from '../../scripts/web/relay';
import type { startWebServer } from '../../scripts/web/server';
import { observeFromEnv } from '../../src/shared/observe/event';
import { observeOriginOf } from '../../src/shared/observe/sink';
import { AuthError, type AuthClient, type TokenSet } from '../../src/chat/adapters/auth/auth-client';

/** Set by the live runner, which signs in to a real `chat auth`; without it the specs use the fake accounts below. */
const LIVE_PASSWORD = process.env.DESKFLOW_WEB_E2E_PASSWORD;
const LIVE_AUTH_URL = process.env.CHAT_AUTH_URL;
const LIVE_SERVER = process.env.DESKFLOW_WEB_E2E_SERVER;
export const E2E_PASSWORD = LIVE_PASSWORD ?? 'e2e-password';

/** An account service that knows every account name and one shared password, rotating refresh tokens like the real one. */
export function fakeAccounts(): AuthClient {
  let n = 0;
  const owners = new Map<string, string>();
  const tokens = (login: string): TokenSet => {
    const refreshToken = `r${++n}`;
    owners.set(refreshToken, login);
    return { accessToken: `a${n}`, accessExpiresIn: 900, refreshToken, sessionExpiresIn: 604_800, user: { id: login, displayName: login[0]!.toUpperCase() + login.slice(1) } };
  };
  return {
    async login(req) {
      if (req.password !== E2E_PASSWORD) throw new AuthError('invalid_credentials');
      return tokens(req.login.trim().toLowerCase());
    },
    async refresh(refreshToken) {
      const login = owners.get(refreshToken);
      if (!login) throw new AuthError('session_ended');
      return tokens(login);
    },
    async logout() { return undefined; },
  };
}

/** Options for `startWebServer`: the given chat server and either the fake accounts or, for the live runner's own chat
 * server only, the real ones (specs that bring a fake chat server keep the fake accounts). */
export function webOptions(server: string, assetsDir: string, mediaUrl?: string | null): Parameters<typeof startWebServer>[0] {
  const live = LIVE_PASSWORD !== undefined && LIVE_AUTH_URL !== undefined && server === LIVE_SERVER;
  const base = mediaUrl ?? (live ? process.env.DESKFLOW_MEDIA_SERVER : undefined);
  const observeOrigin = observeOriginOf(observeFromEnv(process.env));
  return {
    assetsDir, chatServers: parseServerList(server), port: 0,
    // The collector's origin joins the page's connect-src when the runner observes (CHAT_OBSERVE=1).
    ...(observeOrigin && { observeOrigin }),
    // The core's public HTTP base (a fake CS's `httpUrl`, or the live core as scripts/web/main.ts reads it):
    // /api/difference, /api/history and /api/media go there.
    ...(base && { mediaUrl: base }),
    authUrl: live ? LIVE_AUTH_URL : 'http://127.0.0.1:1',
    ...(live ? {} : { createAuth: () => fakeAccounts() }),
  };
}

/** `url` with `?observe=1&run_id=…&observe_url=…` when the runner turned observing on (CHAT_OBSERVE=1, see scripts/okr/common.sh), else as is.
 * The page's reaction events then reach the collector under the run's id, which is how scripts/okr/ledger.mjs finds them. */
export function observedPageUrl(url: string): string {
  const on = observeFromEnv(process.env);
  if (!on) return url;
  const u = new URL(url);
  u.searchParams.set('observe', '1');
  if (on.runId) u.searchParams.set('run_id', on.runId);
  if (on.url) u.searchParams.set('observe_url', on.url);
  return u.href;
}

export async function signInWeb(page: Page, login: string, password = E2E_PASSWORD) {
  await page.getByLabel('Account name').fill(login);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}
