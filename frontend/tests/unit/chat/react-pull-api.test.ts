import { describe, expect, it } from 'vitest';
import { createReactPullClient } from '../../../src/chat/adapters/server/react-pull-api';
import { ReactsError } from '../../../src/chat/adapters/server/reacts-api';
import type { PullReq } from '../../../src/shared/domain/chat-domain';

// POST /reacts/pull (protocol v10): one request shape for every variant, one answer shape (plan P1).

function fakeFetch(answer: () => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer(); }) as unknown as typeof globalThis.fetch;
  return { calls, fetch, api: createReactPullClient({ base: 'http://core', user: 'bob', device: 'pc', fetch, token: async () => 'tok' }) };
}
const reply = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('createReactPullClient', () => {
  it('posts the request as it is, with the device token, and sends each variant\'s fields', async () => {
    const t = fakeFetch(reply({ status: 'OK', synced_at: '2026-12-01T10:00:00Z', chats: [] }));
    const requests: PullReq[] = [
      { chats: [{ conv: 1, msgs: [{ msg: 901, rev: 3 }, { msg: 905, rev: 0 }] }] },
      { queue: 'priority', chats: [{ conv: 1, active: true, msgs: [{ msg: 901, rev: 3 }] }, { conv: 2, msgs: [] }] },
      { queue: 'scheduled', chats: [{ conv: 3, since: '2026-11-30T10:00:00Z', msgs: [{ msg: 7, rev: 1 }] }] },
      { queue: 'background', mode: 'snapshot', chats: [{ conv: 3, max: 200, msgs: [] }] },
    ];
    for (const r of requests) await t.api.pull(r);
    expect(t.calls.map((c) => [c.url, c.init.method, JSON.parse(c.init.body as string)])).toEqual(requests.map((r) => ['http://core/reacts/pull', 'POST', { ...r, max_bytes: 4096 }]));
    const headers = t.calls[0]!.init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['Authorization']).toBe('Bearer tok');
  });

  it('reads counts, mine, who and latest_on_mine; a null counts or mine is empty', async () => {
    const t = fakeFetch(reply({
      status: 'OK', synced_at: '2026-12-01T10:00:00Z',
      chats: [{
        conv: 1,
        msgs: [
          { msg: 901, rev: 4, counts: { '👍': 2 }, mine: ['👍'], who: [{ user: 'alice', emoji: '👍', reacted_at: '2026-12-01T09:59:00Z' }] },
          { msg: 902, rev: 6, counts: null, mine: null },
        ],
        latest_on_mine: { msg: 901, user: 'alice', emoji: '👍', reacted_at: '2026-12-01T09:59:00Z' },
      }],
    }));
    const out = await t.api.pull({ chats: [{ conv: 1, msgs: [] }] });
    expect(out).toEqual({
      status: 'OK', synced_at: '2026-12-01T10:00:00Z',
      chats: [{
        conv: 1,
        msgs: [
          { msg: 901, rev: 4, counts: { '👍': 2 }, mine: ['👍'], who: [{ user: 'alice', emoji: '👍', reacted_at: '2026-12-01T09:59:00Z' }] },
          { msg: 902, rev: 6, counts: {}, mine: [] },
        ],
        latest_on_mine: { msg: 901, user: 'alice', emoji: '👍', reacted_at: '2026-12-01T09:59:00Z' },
      }],
    });
  });

  it('parses LOG_EXPIRED and FORBIDDEN as a status of that chat, beside the chats that answered', async () => {
    const t = fakeFetch(reply({
      status: 'OK', synced_at: '2026-12-01T10:00:00Z',
      chats: [{ conv: 1, status: 'LOG_EXPIRED' }, { conv: 2, status: 'FORBIDDEN' }, { conv: 3, msgs: [] }],
    }));
    const out = await t.api.pull({ chats: [] });
    expect(out.chats).toEqual([{ conv: 1, status: 'LOG_EXPIRED' }, { conv: 2, status: 'FORBIDDEN' }, { conv: 3, msgs: [] }]);
  });

  it('refuses an answer that is not the contract (a bad rev, an unknown status) as unavailable', async () => {
    const bad = fakeFetch(reply({ status: 'OK', synced_at: 'x', chats: [{ conv: 1, msgs: [{ msg: 1, rev: -1, counts: {}, mine: [] }] }] }));
    await expect(bad.api.pull({ chats: [] })).rejects.toMatchObject({ kind: 'unavailable' });
    const odd = fakeFetch(reply({ status: 'OK', synced_at: 'x', chats: [{ conv: 1, status: 'NOPE' }] }));
    await expect(odd.api.pull({ chats: [] })).rejects.toBeInstanceOf(ReactsError);
  });

  it('maps the HTTP status to the error kind: 401 session ended, 400 bad request, 503 retryable', async () => {
    for (const [status, kind, retryable] of [[401, 'session_ended', false], [400, 'bad_request', false], [503, 'unavailable', true]] as const) {
      const t = fakeFetch(reply({}, status));
      const err = await t.api.pull({ chats: [] }).catch((e: unknown) => e);
      expect(err).toMatchObject({ kind, retryable });
    }
  });
});
