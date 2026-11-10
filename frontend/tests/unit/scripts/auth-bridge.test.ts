import { describe, expect, it } from 'vitest';
import { createAuthBridge } from '../../../scripts/web/auth-bridge';
import { AuthError, type AuthClient, type TokenSet } from '../../../src/chat/adapters/auth/auth-client';
import { INVALID_CREDENTIALS, RATE_LIMITED, SESSION_ENDED, SIGNED_OUT_LOCALLY } from '../../../src/shared/domain/auth-copy';

const DEVICE = 'web-123e4567-e89b-42d3-a456-426614174000';

function set(n: number, over: Partial<TokenSet> = {}): TokenSet {
  return { accessToken: `access-${n}`, accessExpiresIn: 900, refreshToken: `refresh-${n}`, sessionExpiresIn: 604_800, user: { id: 'alice', displayName: 'Alice' }, ...over };
}

/** A fake account service: refresh tokens rotate, and the previous one is honoured for 30 s (the real grace window). */
function fakeAuth() {
  const calls = { login: [] as { login: string; deviceId: string; platform: string }[], refresh: [] as string[], logout: [] as string[] };
  let n = 0;
  let current: string | null = null;
  let previous: string | null = null;
  let graceOpen = true;
  let down = false;
  let failLogin: AuthError | null = null;
  let refreshDelay: Promise<void> | null = null;
  const auth: AuthClient = {
    async login(req) {
      calls.login.push({ login: req.login, deviceId: req.deviceId, platform: req.platform });
      if (failLogin) throw failLogin;
      const t = set(++n);
      current = t.refreshToken;
      return t;
    },
    async refresh(token) {
      calls.refresh.push(token);
      if (down) throw new AuthError('unavailable');
      if (refreshDelay) await refreshDelay;
      if (token !== current && !(graceOpen && token === previous)) throw new AuthError('session_ended');
      const t = set(++n);
      previous = current;
      current = t.refreshToken;
      return t;
    },
    async logout(access) {
      calls.logout.push(access);
      if (down) throw new AuthError('unavailable');
      current = null;
    },
  };
  return {
    auth, calls,
    setDown: (v: boolean) => { down = v; },
    closeGrace: () => { graceOpen = false; },
    failLoginWith: (e: AuthError | null) => { failLogin = e; },
    delayRefresh: () => { let release!: () => void; refreshDelay = new Promise<void>((r) => { release = r; }); return release; },
  };
}

function setup(over: { now?: () => number } = {}) {
  const fake = fakeAuth();
  const bridge = createAuthBridge({ auth: fake.auth, newId: () => '123e4567-e89b-42d3-a456-426614174000', sleep: async () => undefined, ...over });
  return { fake, bridge };
}

const cookieValue = (cookies: string[], name: string) => cookies.find((c) => c.startsWith(`${name}=`))?.split(';')[0]?.slice(name.length + 1);

describe('auth bridge', () => {
  it('login sets both cookies with exact attributes', async () => {
    const { bridge } = setup();
    const reply = await bridge.login({ refresh: null, device: null, body: { login: 'alice', password: 'pw' } });
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ user: { id: 'alice', displayName: 'Alice' } });
    expect(reply.cookies).toEqual([
      'deskflow_rt=refresh-1; HttpOnly; SameSite=Strict; Path=/api; Max-Age=604800',
      `deskflow_device=${DEVICE}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=31536000`,
    ]);
  });

  it('never puts a token in a login or session body', async () => {
    const { bridge } = setup();
    const login = await bridge.login({ refresh: null, device: null, body: { login: 'alice', password: 'pw' } });
    const session = await bridge.session({ refresh: 'refresh-1', device: DEVICE });
    expect(JSON.stringify([login.body, session.body])).not.toMatch(/access-|refresh-/);
  });

  it('deskflow_device is reused across logins', async () => {
    const { bridge, fake } = setup();
    await bridge.login({ refresh: null, device: DEVICE, body: { login: 'alice', password: 'pw' } });
    expect(fake.calls.login[0]).toMatchObject({ deviceId: DEVICE, platform: 'web' });
  });

  it('wrong password returns invalid_credentials copy and sets no cookie', async () => {
    const { bridge, fake } = setup();
    fake.failLoginWith(new AuthError('invalid_credentials'));
    const reply = await bridge.login({ refresh: null, device: null, body: { login: 'alice', password: 'nope' } });
    expect(reply).toMatchObject({ status: 401, body: { error: 'invalid_credentials', message: INVALID_CREDENTIALS }, cookies: [] });
  });

  it('rate limited returns its copy', async () => {
    const { bridge, fake } = setup();
    fake.failLoginWith(new AuthError('rate_limited'));
    const reply = await bridge.login({ refresh: null, device: null, body: { login: 'alice', password: 'x' } });
    expect(reply).toMatchObject({ status: 429, body: { error: 'rate_limited', message: RATE_LIMITED } });
  });

  it.each([{}, { login: '', password: 'x' }, { login: 'alice' }, { login: 'a', password: 1 }, { login: 'alice', password: 'x', server: 'localhost:7001' }, null])('rejects the login body %j', async (body) => {
    const { bridge, fake } = setup();
    const reply = await bridge.login({ refresh: null, device: null, body });
    expect(reply.status).toBe(400);
    expect(fake.calls.login).toEqual([]);
  });

  it('request without session but with deskflow_rt rebuilds (bridge restarted)', async () => {
    const first = setup();
    const login = await first.bridge.login({ refresh: null, device: null, body: { login: 'alice', password: 'pw' } });
    const rt = cookieValue(login.cookies, 'deskflow_rt')!;
    const restarted = createAuthBridge({ auth: first.fake.auth, newId: () => 'x', sleep: async () => undefined });
    const reply = await restarted.token({ refresh: rt, device: DEVICE });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ accessToken: 'access-2' });
    expect(cookieValue(reply.cookies, 'deskflow_rt')).toBe('refresh-2');
  });

  it('rebuilds from a token rotated in a lost response', async () => {
    const { bridge, fake } = setup();
    await bridge.login({ refresh: null, device: null, body: { login: 'alice', password: 'pw' } });
    // The bridge died after the auth service rotated refresh-1 -> refresh-2 but before the browser got the cookie.
    await fake.auth.refresh('refresh-1');
    const restarted = createAuthBridge({ auth: fake.auth, newId: () => 'x', sleep: async () => undefined });
    const reply = await restarted.session({ refresh: 'refresh-1', device: DEVICE });
    expect(reply.body).toEqual({ user: { id: 'alice', displayName: 'Alice' }, device: DEVICE });
    expect(cookieValue(reply.cookies, 'deskflow_rt')).toBe('refresh-3');
  });

  it('after the grace window the old token is reuse: session ended and cookies cleared', async () => {
    const { bridge, fake } = setup();
    await bridge.login({ refresh: null, device: null, body: { login: 'alice', password: 'pw' } });
    await fake.auth.refresh('refresh-1');
    fake.closeGrace();
    const restarted = createAuthBridge({ auth: fake.auth, newId: () => 'x', sleep: async () => undefined });
    const reply = await restarted.session({ refresh: 'refresh-1', device: DEVICE });
    expect(reply.body).toEqual({ user: null, notice: SESSION_ENDED });
    expect(reply.cookies).toEqual(expect.arrayContaining([expect.stringMatching(/^deskflow_rt=; .*Max-Age=0$/)]));
  });

  it('concurrent requests trigger one refresh', async () => {
    // Two tabs hold the cookie of a bridge that never saw it: one rebuild, not two.
    const fresh = setup();
    await fresh.bridge.login({ refresh: null, device: null, body: { login: 'alice', password: 'pw' } });
    const restarted = createAuthBridge({ auth: fresh.fake.auth, newId: () => 'x', sleep: async () => undefined });
    const release2 = fresh.fake.delayRefresh();
    const pair = Promise.all([restarted.token({ refresh: 'refresh-1', device: DEVICE }), restarted.token({ refresh: 'refresh-1', device: DEVICE })]);
    release2();
    const [one, two] = await pair;
    expect(fresh.fake.calls.refresh.filter((t) => t === 'refresh-1')).toHaveLength(1);
    expect(one.status).toBe(200);
    expect(two.status).toBe(200);
  });

  it('an access token near expiry is refreshed once for concurrent tabs', async () => {
    let t = 1_000_000;
    const { bridge, fake } = setup({ now: () => t });
    await bridge.login({ refresh: null, device: null, body: { login: 'alice', password: 'pw' } });
    t += 850_000; // under 60 s of the 900 s access token left
    const pair = await Promise.all([bridge.token({ refresh: 'refresh-1', device: DEVICE }), bridge.token({ refresh: 'refresh-1', device: DEVICE })]);
    expect(fake.calls.refresh).toEqual(['refresh-1']);
    for (const reply of pair) {
      expect(reply.body).toMatchObject({ accessToken: 'access-2' });
      expect(cookieValue(reply.cookies, 'deskflow_rt')).toBe('refresh-2');
    }
    // A tab that still holds the old cookie is served within the grace window, then refused.
    expect((await bridge.token({ refresh: 'refresh-1', device: DEVICE })).status).toBe(200);
    t += 31_000;
    fake.closeGrace(); // the account service's own 30 s window has passed too
    const late = await bridge.token({ refresh: 'refresh-1', device: DEVICE });
    expect(late.status).toBe(401);
  });

  it('token without any cookie is session_ended', async () => {
    const { bridge } = setup();
    expect((await bridge.token({ refresh: null, device: null })).status).toBe(401);
  });

  it('a refresh cookie without its device cookie ends the session: the tokens name a device the Worker could not use', async () => {
    const { bridge, fake } = setup();
    await bridge.login({ refresh: null, device: null, body: { login: 'alice', password: 'pw' } });
    const reply = await bridge.session({ refresh: 'refresh-1', device: null });
    expect(reply.body).toEqual({ user: null, notice: SESSION_ENDED });
    expect(reply.cookies).toEqual(expect.arrayContaining([expect.stringMatching(/^deskflow_rt=; .*Max-Age=0$/)]));
    expect(fake.calls.refresh).toEqual([]);
  });

  it('session without a cookie is signed out without a notice', async () => {
    const { bridge, fake } = setup();
    const reply = await bridge.session({ refresh: null, device: null });
    expect(reply).toMatchObject({ status: 200, body: { user: null }, cookies: [] });
    expect(fake.calls.refresh).toEqual([]);
  });

  it('auth down on session returns 503 and keeps the cookie', async () => {
    const { bridge, fake } = setup();
    await bridge.login({ refresh: null, device: null, body: { login: 'alice', password: 'pw' } });
    const restarted = createAuthBridge({ auth: fake.auth, newId: () => 'x', sleep: async () => undefined });
    fake.setDown(true);
    const reply = await restarted.session({ refresh: 'refresh-1', device: DEVICE });
    expect(reply).toMatchObject({ status: 503, body: { error: 'unavailable' }, cookies: [] });
  });

  it('logout revokes the session, clears cookies, and is idempotent', async () => {
    const { bridge, fake } = setup();
    await bridge.login({ refresh: null, device: null, body: { login: 'alice', password: 'pw' } });
    const out = await bridge.logout({ refresh: 'refresh-1', device: DEVICE });
    expect(out.body).toEqual({ notice: null });
    expect(out.cookies).toEqual(expect.arrayContaining([expect.stringMatching(/^deskflow_rt=; .*Max-Age=0$/)]));
    expect(fake.calls.logout).toEqual(['access-1']);
    const again = await bridge.logout({ refresh: null, device: DEVICE });
    expect(again.body).toEqual({ notice: null });
    expect(fake.calls.logout).toHaveLength(1);
  });

  it('logout with auth down clears cookies and sets the notice', async () => {
    const { bridge, fake } = setup();
    await bridge.login({ refresh: null, device: null, body: { login: 'alice', password: 'pw' } });
    fake.setDown(true);
    const out = await bridge.logout({ refresh: 'refresh-1', device: DEVICE });
    expect(out.body).toEqual({ notice: SIGNED_OUT_LOCALLY });
    expect(out.cookies).toEqual(expect.arrayContaining([expect.stringMatching(/^deskflow_rt=; .*Max-Age=0$/)]));
    expect(fake.calls.logout).toHaveLength(2); // one retry
  });

  it('logout in one tab signs out the other tab', async () => {
    const { bridge } = setup();
    await bridge.login({ refresh: null, device: null, body: { login: 'alice', password: 'pw' } });
    await bridge.logout({ refresh: 'refresh-1', device: DEVICE });
    // The browser's cookie jar is shared, so tab B now sends no cookie at all.
    expect((await bridge.token({ refresh: null, device: DEVICE })).status).toBe(401);
    // A tab that still sent the old cookie finds the session gone.
    expect((await bridge.token({ refresh: 'refresh-1', device: DEVICE })).status).toBe(401);
  });

  it('login as another account signs the old one out first', async () => {
    const { bridge, fake } = setup();
    await bridge.login({ refresh: null, device: null, body: { login: 'alice', password: 'pw' } });
    await bridge.login({ refresh: 'refresh-1', device: DEVICE, body: { login: 'bob', password: 'pw' } });
    expect(fake.calls.logout).toEqual(['access-1']);
    expect(fake.calls.login.map((c) => c.login)).toEqual(['alice', 'bob']);
  });
});
