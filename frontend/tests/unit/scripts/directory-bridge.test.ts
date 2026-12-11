import { describe, expect, it } from 'vitest';
import type { BridgeReply, BridgeRequest } from '../../../scripts/web/auth-bridge';
import { createDirectoryBridge } from '../../../scripts/web/directory-bridge';

const REQ: BridgeRequest = { refresh: 'rt', device: null };
const ok = (accessToken = 'access-1', cookies: string[] = []): BridgeReply => ({ status: 200, body: { accessToken, accessExpiresIn: 900 }, cookies });

interface Call { url: string; method: string; authorization: string | null; headers: string[]; body: string | null }

function setup(options: { token?: BridgeReply; upstream?: (call: Call) => Response | Promise<Response> } = {}) {
  const calls: Call[] = [];
  const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const call: Call = { url: String(input), method: init?.method ?? 'GET', authorization: headers.get('authorization'), headers: [...headers.keys()].sort(), body: typeof init?.body === 'string' ? init.body : null };
    calls.push(call);
    return (options.upstream ?? (() => Response.json({})))(call);
  }) as typeof fetch;
  const bridge = createDirectoryBridge({ bridge: { token: async () => options.token ?? ok() }, baseUrl: 'http://auth.test', fetch: fetchFake });
  return { bridge, calls };
}

const searchBody = { users: [{ id: 'bob', display_name: 'Bob' }], total: 1 };

describe('directory bridge', () => {
  it('users calls GET /users/search with the access token and encodes q', async () => {
    const { bridge, calls } = setup({ upstream: () => Response.json(searchBody) });
    const reply = await bridge.users(REQ, { q: 'a&b #%é', limit: '5' });
    expect(reply).toEqual({ status: 200, body: { users: [{ id: 'bob', displayName: 'Bob' }], total: 1 }, cookies: [] });
    expect(calls).toHaveLength(1);
    const upstream = new URL(calls[0]!.url);
    expect(upstream.origin + upstream.pathname).toBe('http://auth.test/users/search');
    expect([...upstream.searchParams.keys()].sort()).toEqual(['limit', 'q']);
    expect(upstream.searchParams.get('q')).toBe('a&b #%é');
    expect(calls[0]).toMatchObject({ method: 'GET', authorization: 'Bearer access-1' });
  });

  it('users rejects q under 2 or over 64 characters with bad_request before calling upstream', async () => {
    const { bridge, calls } = setup({ upstream: () => Response.json(searchBody) });
    for (const q of [null, '', 'a', ' a ', 'x'.repeat(65)]) {
      expect(await bridge.users(REQ, { q, limit: null })).toMatchObject({ status: 400, body: { error: 'bad_request' } });
    }
    expect((await bridge.users(REQ, { q: 'x'.repeat(64), limit: null })).status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it('users clamps limit to 5 and ignores a non-numeric limit', async () => {
    const { bridge, calls } = setup({ upstream: () => Response.json(searchBody) });
    await bridge.users(REQ, { q: 'bo', limit: '500' });
    await bridge.users(REQ, { q: 'bo', limit: 'many' });
    await bridge.users(REQ, { q: 'bo', limit: '2' });
    await bridge.users(REQ, { q: 'bo', limit: '0' });
    expect(calls.map((c) => new URL(c.url).searchParams.get('limit'))).toEqual(['5', '5', '2', '5']);
  });

  it('conversations maps the upstream list to camelCase', async () => {
    const { bridge, calls } = setup({
      upstream: () => Response.json({ conversations: [{ conv_id: 7, kind: 'direct', title: null, peer: 'bob', member_count: 2 }] }),
    });
    expect(await bridge.conversations(REQ)).toEqual({
      status: 200,
      body: { conversations: [{ convId: 7, kind: 'direct', title: null, peer: 'bob', memberCount: 2, members: [] }] },
      cookies: [],
    });
    expect(calls[0]).toMatchObject({ url: 'http://auth.test/conversations', method: 'GET', authorization: 'Bearer access-1' });
  });

  it('create forwards kind, title and members and returns convId', async () => {
    const { bridge, calls } = setup({ upstream: () => Response.json({ conv_id: 9, kind: 'group', title: 'Team', created: true }) });
    const reply = await bridge.create({ ...REQ, body: { kind: 'group', title: 'Team', members: ['bob', 'carol'] } });
    expect(reply).toEqual({ status: 200, body: { convId: 9, kind: 'group', title: 'Team', created: true }, cookies: [] });
    expect(calls[0]).toMatchObject({ url: 'http://auth.test/conversations', method: 'POST', authorization: 'Bearer access-1' });
    expect(JSON.parse(calls[0]!.body!)).toEqual({ kind: 'group', title: 'Team', members: ['bob', 'carol'] });
  });

  it('create rejects an unknown key, a bad kind, 0 or 101 members, a title over 200 with bad_request', async () => {
    const { bridge, calls } = setup();
    const many = (n: number) => Array.from({ length: n }, (_, i) => `u${i}`);
    const bad: unknown[] = [
      { kind: 'direct', members: ['bob'], extra: 1 },
      { kind: 'channel', members: ['bob'] },
      { kind: 'group', members: [] },
      { kind: 'group', members: many(101) },
      { kind: 'group', title: 'x'.repeat(201), members: ['bob'] },
      { kind: 'direct', members: [''] },
      null,
      'nope',
      undefined,
    ];
    for (const body of bad) {
      expect(await bridge.create({ ...REQ, body })).toMatchObject({ status: 400, body: { error: 'bad_request' } });
    }
    expect(calls).toHaveLength(0);
  });

  it('a 401 from token becomes session_ended', async () => {
    const { bridge, calls } = setup({ token: { status: 401, body: { error: 'session_ended' }, cookies: ['deskflow_rt=; Max-Age=0'] } });
    const expected = { status: 401, body: { error: 'session_ended' }, cookies: ['deskflow_rt=; Max-Age=0'] };
    expect(await bridge.conversations(REQ)).toEqual(expected);
    expect(await bridge.users(REQ, { q: 'bo', limit: null })).toEqual(expected);
    expect(await bridge.create({ ...REQ, body: { kind: 'direct', members: ['bob'] } })).toEqual(expected);
    expect(calls).toHaveLength(0);
  });

  it('a rotated refresh cookie from token reaches the browser', async () => {
    const rotated = ['deskflow_rt=refresh-2; HttpOnly'];
    const { bridge } = setup({ token: ok('access-2', rotated), upstream: () => Response.json({ conversations: [] }) });
    expect(await bridge.conversations(REQ)).toEqual({ status: 200, body: { conversations: [] }, cookies: rotated });
  });

  it('a token failure that is not a 401, or a 200 without an access token, becomes unavailable', async () => {
    for (const token of [{ status: 503, body: { error: 'unavailable' }, cookies: [] }, { status: 200, body: {}, cookies: [] }, { status: 200, body: { accessToken: 5 }, cookies: [] }]) {
      const { bridge, calls } = setup({ token });
      expect(await bridge.conversations(REQ)).toMatchObject({ status: 503, body: { error: 'unavailable' } });
      expect(calls).toHaveLength(0);
    }
  });

  it('a 401 from upstream becomes session_ended', async () => {
    const { bridge } = setup({ upstream: () => Response.json({ error: 'session_ended' }, { status: 401 }) });
    expect(await bridge.conversations(REQ)).toMatchObject({ status: 401, body: { error: 'session_ended' } });
  });

  it('a 5xx, a timeout or a bad upstream body becomes unavailable', async () => {
    const cases: Array<() => Response | Promise<Response>> = [
      () => new Response('boom', { status: 500 }),
      () => { throw new DOMException('timed out', 'TimeoutError'); },
      () => Response.json({ conversations: 'nope' }),
      () => new Response('not json', { status: 200 }),
    ];
    for (const upstream of cases) {
      const { bridge } = setup({ upstream });
      expect(await bridge.conversations(REQ)).toMatchObject({ status: 503, body: { error: 'unavailable' }, cookies: [] });
    }
  });

  it('an upstream unknown_member becomes 404 unknown_member', async () => {
    const { bridge } = setup({ upstream: () => Response.json({ error: 'unknown_member' }, { status: 404 }) });
    expect(await bridge.create({ ...REQ, body: { kind: 'direct', members: ['ghost'] } })).toMatchObject({ status: 404, body: { error: 'unknown_member' } });
  });

  it('presence calls GET /presence with the token and the names', async () => {
    const { bridge, calls } = setup({ upstream: () => Response.json({ online: ['bob'] }) });
    const reply = await bridge.presence(REQ, { users: ' bob, cy ,,bob' });
    expect(reply).toEqual({ status: 200, body: { online: ['bob'] }, cookies: [] });
    const upstream = new URL(calls[0]!.url);
    expect(upstream.origin + upstream.pathname).toBe('http://auth.test/presence');
    expect(upstream.searchParams.get('users')).toBe('bob,cy');
    expect(calls[0]).toMatchObject({ method: 'GET', authorization: 'Bearer access-1' });
  });

  it('presence takes 100 names and a 101st is bad_request before calling upstream', async () => {
    const { bridge, calls } = setup({ upstream: () => Response.json({ online: [] }) });
    const names = (n: number) => Array.from({ length: n }, (_, i) => `u${i}`).join(',');
    expect((await bridge.presence(REQ, { users: names(100) })).status).toBe(200);
    expect(await bridge.presence(REQ, { users: names(101) })).toMatchObject({ status: 400, body: { error: 'bad_request' } });
    expect(calls).toHaveLength(1);
  });

  it('presence rejects a name that is not an account name', async () => {
    const { bridge, calls } = setup();
    for (const users of ['bob,Not A Name', '../admin', 'x'.repeat(65)]) {
      expect(await bridge.presence(REQ, { users })).toMatchObject({ status: 400, body: { error: 'bad_request' } });
    }
    expect(calls).toHaveLength(0);
  });

  it('presence with no names still asks upstream, which answers an empty list', async () => {
    const { bridge, calls } = setup({ upstream: () => Response.json({ online: [] }) });
    expect(await bridge.presence(REQ, { users: null })).toMatchObject({ status: 200, body: { online: [] } });
    expect(calls).toHaveLength(1);
  });

  it('presence follows the same session and failure rules as the other calls', async () => {
    const ended = setup({ token: { status: 401, body: { error: 'session_ended' }, cookies: [] } });
    expect(await ended.bridge.presence(REQ, { users: 'bob' })).toMatchObject({ status: 401, body: { error: 'session_ended' } });
    const down = setup({ upstream: () => new Response('boom', { status: 500 }) });
    expect(await down.bridge.presence(REQ, { users: 'bob' })).toMatchObject({ status: 503, body: { error: 'unavailable' } });
    const bad = setup({ upstream: () => Response.json({ online: 'bob' }) });
    expect(await bad.bridge.presence(REQ, { users: 'bob' })).toMatchObject({ status: 503, body: { error: 'unavailable' } });
  });

  it('no request path or header is forwarded beyond the fixed upstream path', async () => {
    const { bridge, calls } = setup({ upstream: () => Response.json({ conversations: [], users: [], total: 0, conv_id: 1, kind: 'direct', created: false }) });
    const hostile = { refresh: 'rt', device: 'web-x', body: { kind: 'direct', members: ['bob'] } };
    await bridge.conversations(hostile);
    await bridge.users(hostile, { q: '../../admin', limit: '5' });
    await bridge.create(hostile);
    await bridge.presence(hostile, { users: 'bob' });
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(['/conversations', '/users/search', '/conversations', '/presence']);
    for (const call of calls) {
      expect(new URL(call.url).origin).toBe('http://auth.test');
      expect(call.headers.filter((name) => name !== 'content-type')).toEqual(['authorization']);
    }
  });
});
