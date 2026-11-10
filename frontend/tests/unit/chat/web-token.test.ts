import { describe, expect, it, vi } from 'vitest';
import { AuthError } from '../../../src/chat/adapters/auth/auth-client';
import { chatServersOf, createWebDeviceSource, createWebTokenSource } from '../../../src/chat/web/web-token';

const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('createWebTokenSource', () => {
  it('posts to the bridge and returns the access token', async () => {
    const doFetch = vi.fn(reply(200, { accessToken: 'abc', accessExpiresIn: 900 }));
    expect(await createWebTokenSource(doFetch as unknown as typeof fetch)()).toBe('abc');
    expect(doFetch).toHaveBeenCalledWith('/api/auth/token', expect.objectContaining({ method: 'POST' }));
  });

  it('a 401 is session_ended', async () => {
    await expect(createWebTokenSource(reply(401, { error: 'session_ended' }))()).rejects.toMatchObject({ code: 'session_ended' });
  });

  it.each([[503, { error: 'unavailable' }], [200, {}], [200, { accessToken: '' }], [500, null]])('status %i with %j is only unavailable', async (status, body) => {
    await expect(createWebTokenSource(reply(status, body))()).rejects.toEqual(new AuthError('unavailable'));
  });

  it('a network failure is unavailable', async () => {
    await expect(createWebTokenSource((async () => { throw new TypeError('network'); }) as unknown as typeof fetch)()).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('chatServersOf', () => {
  it('turns the config list into targets in order', () => {
    expect(chatServersOf({ chatServers: ['127.0.0.1:7001', '[::1]:7002'] })).toEqual([{ host: '127.0.0.1', port: 7001 }, { host: '::1', port: 7002 }]);
  });
  it.each([{}, { chatServers: 'x' }, { chatServers: [1] }, { chatServers: [] }, { chatServers: ['example.com:1'] }])('refuses %j', (config) => {
    expect(() => chatServersOf(config)).toThrow();
  });
});

describe('createWebDeviceSource', () => {
  it('returns the device the browser signed in with', async () => {
    expect(await createWebDeviceSource(reply(200, { user: { id: 'alice' }, device: 'web-1' }))()).toBe('web-1');
  });
  it('a session with no device is session_ended', async () => {
    await expect(createWebDeviceSource(reply(200, { user: null, notice: 'x' }))()).rejects.toMatchObject({ code: 'session_ended' });
  });
  it.each([[503, { error: 'unavailable' }], [500, null]])('status %i is only unavailable', async (status, body) => {
    await expect(createWebDeviceSource(reply(status, body))()).rejects.toMatchObject({ code: 'unavailable' });
  });
});
