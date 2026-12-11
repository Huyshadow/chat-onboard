import { describe, expect, it, vi } from 'vitest';
import { createDirectoryClient, DirectoryError } from '../../../src/chat/adapters/directory/directory-client';

const reply = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function client(fetchImpl: typeof fetch, getToken = async () => 'access-1') {
  return createDirectoryClient({ baseUrl: 'http://127.0.0.1:8100', getToken, fetch: fetchImpl });
}

describe('directory client requests', () => {
  it('search sends the query and limit with the access token, and camel-cases the hits', async () => {
    const fetchMock = vi.fn(async () => reply(200, { users: [{ id: 'bob', display_name: 'Bob Tran' }], total: 38 }));
    const out = await client(fetchMock as never).search('bo b', 5);
    expect(out).toEqual({ users: [{ id: 'bob', displayName: 'Bob Tran' }], total: 38 });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8100/users/search?q=bo+b&limit=5');
    expect(init.method).toBe('GET');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer access-1');
  });

  it('create posts the kind, title and members and reads the outcome', async () => {
    const fetchMock = vi.fn(async () => reply(201, { conv_id: 42, kind: 'group', title: 'Trip', created: true }));
    const out = await client(fetchMock as never).create({ kind: 'group', title: 'Trip', members: ['bob', 'cy'] });
    expect(out).toEqual({ convId: 42, kind: 'group', title: 'Trip', created: true });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8100/conversations');
    expect(JSON.parse(init.body as string)).toEqual({ kind: 'group', title: 'Trip', members: ['bob', 'cy'] });
  });

  it('create of an existing direct chat answers created false and no title', async () => {
    const out = await client((async () => reply(200, { conv_id: 7, kind: 'direct', created: false })) as never).create({ kind: 'direct', members: ['bob'] });
    expect(out).toEqual({ convId: 7, kind: 'direct', title: null, created: false });
  });

  it('list returns each conversation with its title and peer', async () => {
    const body = { conversations: [{ conv_id: 1, kind: 'direct', title: 'Bob Tran', peer: 'bob', member_count: 2, members: [{ id: 'alice', display_name: 'Alice' }, { id: 'bob', display_name: 'Bob Tran' }] }, { conv_id: 2, kind: 'group', title: null, peer: null, member_count: 3 }] };
    const out = await client((async () => reply(200, body)) as never).list();
    expect(out).toEqual([
      { convId: 1, kind: 'direct', title: 'Bob Tran', peer: 'bob', memberCount: 2, members: [{ userId: 'alice', name: 'Alice' }, { userId: 'bob', name: 'Bob Tran' }] },
      // An older server sends no members.
      { convId: 2, kind: 'group', title: null, peer: null, memberCount: 3, members: [] },
    ]);
  });

  it('presence asks for the users with the access token and returns who is online', async () => {
    const fetchMock = vi.fn(async () => reply(200, { online: ['bob'] }));
    const out = await client(fetchMock as never).presence(['bob', 'cy']);
    expect(out).toEqual(['bob']);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URL(url).pathname).toBe('/presence');
    expect(new URL(url).searchParams.get('users')).toBe('bob,cy');
    expect(init.method).toBe('GET');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer access-1');
  });

  it('presence parses {online: []}', async () => {
    expect(await client((async () => reply(200, { online: [] })) as never).presence(['bob'])).toEqual([]);
  });

  it('presence with a bad body is unavailable', async () => {
    for (const body of [{ online: 'bob' }, { online: [3] }, {}, null]) {
      await expect(client((async () => reply(200, body)) as never).presence(['bob'])).rejects.toMatchObject({ code: 'unavailable' });
    }
  });

  it('takes the token for each call, so a refreshed one is used', async () => {
    const tokens = ['a', 'b'];
    const fetchMock = vi.fn(async () => reply(200, { conversations: [] }));
    const c = client(fetchMock as never, async () => tokens.shift()!);
    await c.list();
    await c.list();
    const used = (fetchMock.mock.calls as unknown as [string, RequestInit][]).map(([, init]) => new Headers(init.headers).get('authorization'));
    expect(used).toEqual(['Bearer a', 'Bearer b']);
  });
});

describe('directory client error mapping', () => {
  const failing = (status: number, body?: unknown) => client((async () => reply(status, body)) as never).list();

  it.each([
    [401, { error: 'session_ended' }, 'session_ended'],
    [400, { error: 'bad_request' }, 'bad_request'],
    [404, { error: 'unknown_member' }, 'unknown_member'],
    [500, { error: 'internal' }, 'unavailable'],
    [503, undefined, 'unavailable'],
    [401, undefined, 'session_ended'],
    [404, undefined, 'unavailable'],
  ])('%i %j -> %s', async (status, body, code) => {
    await expect(failing(status, body)).rejects.toMatchObject({ name: 'DirectoryError', code });
  });

  it('a network error, a malformed body and a token that cannot be had are described by their cause', async () => {
    const down = client((async () => { throw new TypeError('fetch failed'); }) as never);
    await expect(down.list()).rejects.toMatchObject({ code: 'unavailable' });
    await expect(failing(200, { nope: true })).rejects.toBeInstanceOf(DirectoryError);
    const ended = client((async () => reply(200, {})) as never, async () => { throw Object.assign(new Error('auth session_ended'), { code: 'session_ended' }); });
    await expect(ended.list()).rejects.toMatchObject({ code: 'session_ended' });
    const offline = client((async () => reply(200, {})) as never, async () => { throw new Error('boom'); });
    await expect(offline.list()).rejects.toMatchObject({ code: 'unavailable' });
  });
});
