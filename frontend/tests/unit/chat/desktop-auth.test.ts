import { describe, expect, it, vi } from 'vitest';
import { AuthError, type AuthClient, type TokenSet } from '../../../src/chat/adapters/auth/auth-client';
import { createTokenKeeper } from '../../../src/chat/application/session/token-keeper';
import type { StoredSession } from '../../../src/main/application/desktop-auth-ports';
import { createDesktopAuth } from '../../../src/main/application/desktop-auth';

const NOW = 1_800_000_000_000;
const tokens = (n: number): TokenSet => ({
  accessToken: `at-${n}`, accessExpiresIn: 900, refreshToken: `rt-${n}`, sessionExpiresIn: 604_800, user: { id: 'bob', displayName: 'Bob' },
});

function setup(stored: StoredSession | null = null) {
  const calls: string[] = [];
  let saved: StoredSession | null = stored;
  const auth: AuthClient = {
    login: vi.fn(async () => { calls.push('login'); return tokens(1); }),
    refresh: vi.fn(async (rt: string) => { calls.push(`refresh:${rt}`); return tokens(2); }),
    logout: vi.fn(async () => { calls.push('logout'); }),
  };
  const store = {
    load: vi.fn(async () => saved),
    save: vi.fn(async (s: StoredSession) => { calls.push('save'); saved = s; }),
    clear: vi.fn(async () => { calls.push('clear'); saved = null; }),
  };
  let clock = NOW;
  const desktop = createDesktopAuth({ auth, store, createKeeper: createTokenKeeper, now: () => clock, logoutRetryMs: 1 });
  return { desktop, auth, store, calls, saved: () => saved, advance: (ms: number) => { clock += ms; } };
}
const stored = (over: Partial<StoredSession> = {}): StoredSession => ({ refreshToken: 'rt-0', sessionExpiresAt: NOW + 3_600_000, user: { id: 'bob', displayName: 'Bob' }, ...over });

describe('desktop auth', () => {
  it('restore refreshes a stored session and saves the rotated token', async () => {
    const t = setup(stored());
    expect(await t.desktop.restore()).toEqual({ user: { id: 'bob', displayName: 'Bob' } });
    expect(t.calls).toEqual(['refresh:rt-0', 'save']);
    expect(t.saved()?.refreshToken).toBe('rt-2');
    expect(await t.desktop.getToken()).toBe('at-2');
  });

  it('expired stored session is discarded offline', async () => {
    const t = setup(stored({ sessionExpiresAt: NOW - 1 }));
    expect(await t.desktop.restore()).toBeNull();
    expect(t.auth.refresh).not.toHaveBeenCalled();
    expect(t.calls).toEqual(['clear']);
  });

  it('restore without a stored session is null and asks nobody', async () => {
    const t = setup(null);
    expect(await t.desktop.restore()).toBeNull();
    expect(t.calls).toEqual([]);
  });

  it('restore with auth unavailable keeps the token and returns the user, so an offline start opens history', async () => {
    const t = setup(stored());
    vi.mocked(t.auth.refresh).mockRejectedValueOnce(new AuthError('unavailable'));
    expect(await t.desktop.restore()).toEqual({ user: { id: 'bob', displayName: 'Bob' } });
    expect(t.store.clear).not.toHaveBeenCalled();
    expect(t.saved()?.refreshToken).toBe('rt-0');
    // The next getToken retries the refresh once the service is back.
    expect(await t.desktop.getToken()).toBe('at-2');
  });

  it('session_ended at restore clears the store', async () => {
    const t = setup(stored());
    vi.mocked(t.auth.refresh).mockRejectedValueOnce(new AuthError('session_ended'));
    expect(await t.desktop.restore()).toBeNull();
    expect(t.saved()).toBeNull();
  });

  it('login saves before resolving, with the absolute session expiry', async () => {
    const t = setup();
    const result = await t.desktop.login('bob', 'pw', 'electron-1');
    expect(result).toEqual({ user: { id: 'bob', displayName: 'Bob' } });
    expect(t.calls).toEqual(['login', 'save']);
    expect(t.saved()).toEqual({ refreshToken: 'rt-1', sessionExpiresAt: NOW + 604_800_000, user: { id: 'bob', displayName: 'Bob' } });
    expect(t.auth.login).toHaveBeenCalledWith({ login: 'bob', password: 'pw', deviceId: 'electron-1', platform: 'electron' });
  });

  it('a wrong password rejects with the auth error and stores nothing', async () => {
    const t = setup();
    vi.mocked(t.auth.login).mockRejectedValueOnce(new AuthError('invalid_credentials'));
    await expect(t.desktop.login('bob', 'x', 'electron-1')).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(t.store.save).not.toHaveBeenCalled();
  });

  it('a save that fails does not block login or token refreshes', async () => {
    const t = setup();
    t.store.save.mockRejectedValue(new Error('no keyring'));
    await expect(t.desktop.login('bob', 'pw', 'electron-1')).resolves.toBeTruthy();
    await expect(t.desktop.getToken()).resolves.toBe('at-1');
  });

  it('logout clears the store first, then tells the server', async () => {
    const t = setup(stored());
    await t.desktop.restore();
    t.calls.length = 0;
    expect(await t.desktop.logout()).toEqual({ notice: null });
    expect(t.calls).toEqual(['clear', 'logout']);
    await expect(t.desktop.getToken()).rejects.toMatchObject({ code: 'session_ended' });
  });

  it('logout with auth down clears the store, retries once and returns the notice', async () => {
    const t = setup(stored());
    await t.desktop.restore();
    vi.mocked(t.auth.logout).mockRejectedValue(new AuthError('unavailable'));
    expect(await t.desktop.logout()).toEqual({ notice: 'Signed out on this device; the server will expire the session.' });
    expect(t.auth.logout).toHaveBeenCalledTimes(2);
    expect(t.saved()).toBeNull();
  });

  it('logout with no session does nothing', async () => {
    const t = setup();
    expect(await t.desktop.logout()).toEqual({ notice: null });
    expect(t.auth.logout).not.toHaveBeenCalled();
  });

  it('session_ended from a later refresh clears the store and ends the session', async () => {
    const t = setup(stored());
    await t.desktop.restore();
    t.advance(901_000); // the access token has run out
    vi.mocked(t.auth.refresh).mockRejectedValueOnce(new AuthError('session_ended'));
    await expect(t.desktop.getToken()).rejects.toMatchObject({ code: 'session_ended' });
    expect(t.saved()).toBeNull();
    await expect(t.desktop.getToken()).rejects.toMatchObject({ code: 'session_ended' });
  });
});
