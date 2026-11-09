import { describe, expect, it, vi } from 'vitest';
import { AuthError, createAuthClient } from '../../../src/chat/adapters/auth/auth-client';

const tokens = {
  access_token: 'at', access_expires_in: 900, refresh_token: 'rt', session_expires_in: 604_800,
  user: { id: 'alice', display_name: 'Alice' },
};
const reply = (status: number, body?: unknown, headers: Record<string, string> = {}) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function client(fetchImpl: typeof fetch) {
  return createAuthClient({ baseUrl: 'http://127.0.0.1:8100', fetch: fetchImpl });
}

describe('auth client requests', () => {
  it('login posts the credentials and returns camel-cased tokens', async () => {
    const fetchMock = vi.fn(async () => reply(200, tokens));
    const set = await client(fetchMock as never).login({ login: 'alice', password: 'pw', deviceId: 'web-1', platform: 'web' });
    expect(set).toEqual({ accessToken: 'at', accessExpiresIn: 900, refreshToken: 'rt', sessionExpiresIn: 604_800, user: { id: 'alice', displayName: 'Alice' } });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8100/auth/login');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ login: 'alice', password: 'pw', device_id: 'web-1', platform: 'web' });
  });

  it('refresh posts the refresh token; logout sends the access token as a bearer', async () => {
    const fetchMock = vi.fn(async (url: string) => (url.endsWith('/logout') ? reply(204) : reply(200, tokens)));
    const c = client(fetchMock as never);
    await c.refresh('old-rt');
    await c.logout('at');
    const [refreshCall, logoutCall] = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(JSON.parse(refreshCall![1].body as string)).toEqual({ refresh_token: 'old-rt' });
    expect(new Headers(logoutCall![1].headers).get('authorization')).toBe('Bearer at');
  });
});

describe('auth client error mapping', () => {
  const failing = (status: number, body?: unknown) => client((async () => reply(status, body)) as never).login({ login: 'a', password: 'b', deviceId: 'd', platform: 'web' });

  it.each([
    [401, { error: 'invalid_credentials' }, 'invalid_credentials'],
    [401, { error: 'session_ended' }, 'session_ended'],
    [403, { error: 'device_revoked' }, 'device_revoked'],
    [429, { error: 'rate_limited' }, 'rate_limited'],
    [400, { error: 'bad_request' }, 'bad_request'],
    [500, { error: 'internal' }, 'unavailable'],
    [503, undefined, 'unavailable'],
    [401, undefined, 'session_ended'],
  ])('%i %j -> %s', async (status, body, code) => {
    await expect(failing(status, body)).rejects.toMatchObject({ name: 'AuthError', code });
  });

  it('a network error is unavailable, and a 200 with a malformed body is too', async () => {
    const down = client((async () => { throw new TypeError('fetch failed'); }) as never);
    await expect(down.refresh('rt')).rejects.toBeInstanceOf(AuthError);
    await expect(down.refresh('rt')).rejects.toMatchObject({ code: 'unavailable' });
    await expect(failing(200, { nope: true })).rejects.toMatchObject({ code: 'unavailable' });
  });
});
