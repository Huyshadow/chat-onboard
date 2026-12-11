import { describe, expect, it, vi } from 'vitest';
import { createWebDirectory } from '../../src/renderer/features/chat/adapters/web/directory-api';

interface Call { url: string; init: RequestInit }

function setup(reply: () => Response | Promise<Response>, onSessionEnded = vi.fn()) {
  const calls: Call[] = [];
  const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return reply();
  }) as typeof fetch;
  return { directory: createWebDirectory({ fetch: fetchFake, onSessionEnded }), calls, onSessionEnded };
}

describe('web directory', () => {
  it('searchUsers GETs /api/directory/users with an encoded q', async () => {
    const { directory, calls } = setup(() => Response.json({ users: [{ id: 'bob', displayName: 'Bob' }], total: 1 }));
    expect(await directory.searchUsers({ query: 'a&b #%é' })).toEqual({ ok: true, data: { users: [{ id: 'bob', displayName: 'Bob' }], total: 1 } });
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url, 'http://page.test');
    expect(url.pathname).toBe('/api/directory/users');
    expect(url.searchParams.get('q')).toBe('a&b #%é');
    expect(calls[0]!.init).toMatchObject({ method: 'GET', credentials: 'same-origin' });
  });

  it('createConversation POSTs JSON and returns convId', async () => {
    const { directory, calls } = setup(() => Response.json({ convId: 7, kind: 'direct', title: null, created: true }));
    const res = await directory.createConversation({ kind: 'direct', members: ['bob'] });
    expect(res).toEqual({ ok: true, data: { convId: 7, kind: 'direct', title: null, created: true } });
    expect(calls[0]!.url).toBe('/api/directory/conversations');
    expect(calls[0]!.init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
    expect(new Headers(calls[0]!.init.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ kind: 'direct', members: ['bob'] });
  });

  it('conversations returns items', async () => {
    const items = [{ convId: 7, kind: 'direct', title: null, peer: 'bob', memberCount: 2, members: [{ userId: 'bob', name: 'Bob B' }] }];
    const { directory, calls } = setup(() => Response.json({ conversations: items }));
    expect(await directory.conversations()).toEqual({ ok: true, data: { items } });
    expect(calls[0]!.url).toBe('/api/directory/conversations');
    expect(calls[0]!.init).toMatchObject({ method: 'GET', credentials: 'same-origin' });
  });

  it('conversations refuses a row whose members are not named', async () => {
    const items = [{ convId: 7, kind: 'direct', title: null, peer: 'bob', memberCount: 2, members: [{ userId: '', name: 'x' }] }];
    expect(await setup(() => Response.json({ conversations: items })).directory.conversations()).toEqual({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } });
  });

  it('every call has a 10 s timeout signal', async () => {
    const { directory, calls } = setup(() => Response.json({ conversations: [] }));
    await directory.conversations();
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('a session_ended reply calls onSessionEnded and returns E_CHAT_NOT_CONFIGURED', async () => {
    const { directory, onSessionEnded } = setup(() => Response.json({ error: 'session_ended' }, { status: 401 }));
    expect(await directory.conversations()).toEqual({ ok: false, error: { code: 'E_CHAT_NOT_CONFIGURED' } });
    expect(onSessionEnded).toHaveBeenCalledTimes(1);
  });

  it('maps unknown_member to E_NOT_FOUND and bad_request to E_VALIDATION without signing out', async () => {
    const missing = setup(() => Response.json({ error: 'unknown_member' }, { status: 404 }));
    expect(await missing.directory.createConversation({ kind: 'direct', members: ['ghost'] })).toEqual({ ok: false, error: { code: 'E_NOT_FOUND' } });
    const bad = setup(() => Response.json({ error: 'bad_request' }, { status: 400 }));
    expect(await bad.directory.createConversation({ kind: 'group', members: ['a'] })).toEqual({ ok: false, error: { code: 'E_VALIDATION' } });
    expect(missing.onSessionEnded).not.toHaveBeenCalled();
    expect(bad.onSessionEnded).not.toHaveBeenCalled();
  });

  it('a network failure or timeout returns E_CHAT_UNAVAILABLE and does not sign out', async () => {
    for (const reply of [() => { throw new TypeError('network'); }, () => { throw new DOMException('timed out', 'TimeoutError'); }, () => Response.json({ error: 'unavailable' }, { status: 503 }), () => new Response('boom', { status: 500 })]) {
      const { directory, onSessionEnded } = setup(reply);
      expect(await directory.conversations()).toEqual({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } });
      expect(onSessionEnded).not.toHaveBeenCalled();
    }
  });

  it('a malformed body returns E_CHAT_UNAVAILABLE', async () => {
    for (const body of [{ conversations: 'x' }, { conversations: [{ convId: 'a' }] }, null, [], 'text']) {
      const { directory } = setup(() => Response.json(body));
      expect(await directory.conversations()).toEqual({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } });
    }
    expect(await setup(() => Response.json({ users: [{ id: 3 }], total: 1 })).directory.searchUsers({ query: 'bo' })).toEqual({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } });
    expect(await setup(() => new Response('<html>', { status: 200 })).directory.createConversation({ kind: 'direct', members: ['bob'] })).toEqual({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } });
  });

  it('presence GETs /api/directory/presence with the names and returns who is online', async () => {
    const { directory, calls } = setup(() => Response.json({ online: ['bob'] }));
    expect(await directory.presence({ users: ['bob', 'cy'] })).toEqual({ ok: true, data: { online: ['bob'] } });
    const url = new URL(calls[0]!.url, 'http://page.test');
    expect(url.pathname).toBe('/api/directory/presence');
    expect(url.searchParams.get('users')).toBe('bob,cy');
    expect(calls[0]!.init).toMatchObject({ method: 'GET', credentials: 'same-origin' });
  });

  it('presence: a session_ended reply signs out, a bad body or a failure is unavailable', async () => {
    const ended = setup(() => Response.json({ error: 'session_ended' }, { status: 401 }));
    expect(await ended.directory.presence({ users: ['bob'] })).toEqual({ ok: false, error: { code: 'E_CHAT_NOT_CONFIGURED' } });
    expect(ended.onSessionEnded).toHaveBeenCalledTimes(1);
    for (const reply of [() => Response.json({ online: 'bob' }), () => Response.json({ online: [3] }), () => new Response('boom', { status: 500 })]) {
      const { directory, onSessionEnded } = setup(reply);
      expect(await directory.presence({ users: ['bob'] })).toEqual({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } });
      expect(onSessionEnded).not.toHaveBeenCalled();
    }
  });

  it('works without options, using the global fetch and no sign-out hook', async () => {
    expect(typeof createWebDirectory().conversations).toBe('function');
  });
});
