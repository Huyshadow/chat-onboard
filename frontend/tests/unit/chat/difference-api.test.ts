import { describe, expect, it } from 'vitest';
import { createDifferenceClient, DifferenceError } from '../../../src/chat/adapters/server/difference-api';

interface Call { url: string; headers: Record<string, string> }

/** A fetch that answers from a queue and records each request's URL and headers. */
function fakeFetch(answers: (() => Response)[]) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), headers: { ...(init?.headers as Record<string, string>) } });
    const next = answers.shift();
    if (!next) throw new Error('no answer queued');
    return next();
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const limited = (secs: string) => json({ code: 'rate_limited', retry_after_ms: Number(secs) * 1000 }, 429, { 'Retry-After': secs });

const wireMessage = (convId: number, serverId: number, extra: Record<string, unknown> = {}) => ({
  conv_id: convId, server_id: serverId, server_msg_id: `m-${serverId}`, sender: 'alice', sender_device: 'pc', body: `hi ${serverId}`, ts: 1_700_000_000_000 + serverId, ...extra,
});

function client(answers: (() => Response)[], token?: () => Promise<string>) {
  const f = fakeFetch(answers);
  return { ...f, api: createDifferenceClient({ base: 'http://127.0.0.1:8001', user: 'bob', device: 'pc', fetch: f.fetch, ...(token && { token }) }) };
}

describe('getDifference over HTTP', () => {
  it('429 → retryAfterMs from Retry-After seconds × 1000', async () => {
    const t = client([limited('3')]);
    await expect(t.api.getDifference(7)).resolves.toEqual({ retryAfterMs: 3_000 });
  });

  it('retry is the SAME request (same URL)', async () => {
    const t = client([limited('1'), json({ updates: [], pts: 7, more: false })]);
    await t.api.getDifference(7);
    await expect(t.api.getDifference(7)).resolves.toEqual({ updates: [], pts: 7, more: false, receipts: [] });
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1]!.url).toBe(t.calls[0]!.url);
    expect(t.calls[0]!.url).toBe('http://127.0.0.1:8001/difference?pts=7');
    expect(t.calls[1]!.headers).toEqual(t.calls[0]!.headers);
  });

  it('a 429 without a usable Retry-After waits the server minimum of 1 s', async () => {
    const t = client([json({ code: 'rate_limited' }, 429)]);
    await expect(t.api.getDifference(7)).resolves.toEqual({ retryAfterMs: 1_000 });
  });

  it('sends the identity headers and the device token as a Bearer', async () => {
    const t = client([json({ updates: [], pts: 0, more: false })], async () => 'tok');
    await t.api.getDifference(0);
    expect(t.calls[0]!.headers).toMatchObject({ 'X-Chat-User': 'bob', 'X-Chat-Device': 'pc', Authorization: 'Bearer tok' });
  });

  it('marks the request after a more=true page with X-Difference-Continue: 1, and only that one', async () => {
    const t = client([
      json({ updates: [{ pts: 1000, pts_count: 1, kind: 'read', conv_id: 1 }], pts: 1000, more: true }),
      json({ updates: [], pts: 1000, more: false }),
      json({ updates: [], pts: 1000, more: false }),
    ]);
    await t.api.getDifference(999);
    await t.api.getDifference(1000);
    await t.api.getDifference(1000);
    expect(t.calls[0]!.headers['X-Difference-Continue']).toBeUndefined();
    expect(t.calls[1]!.headers['X-Difference-Continue']).toBe('1');
    // That loop ended with more=false: the next call starts a new, rate-limited loop.
    expect(t.calls[2]!.headers['X-Difference-Continue']).toBeUndefined();
  });

  it('a call from another pts than the more=true page (a rewind after a failed save) is not a continuation', async () => {
    const t = client([json({ updates: [], pts: 50, more: true }), json({ updates: [], pts: 50, more: false })]);
    await t.api.getDifference(10);
    await t.api.getDifference(10);
    expect(t.calls[1]!.headers['X-Difference-Continue']).toBeUndefined();
  });

  it('maps updates to the inbound queue shape, with the message, reactions and conversation', async () => {
    const t = client([json({
      updates: [
        { pts: 5, pts_count: 1, kind: 'message', conv_id: 3, server_id: 9, message: wireMessage(3, 9, {
          reactions: [{ user_id: 'carol', react_key: 'heart', count: '2' }], reaction_revision: '4',
        }) },
        { pts: 6, pts_count: 1, kind: 'member_add', conv_id: 4, server_id: 0, conv: { conv_id: 4, kind: 'group', title: null, members: ['bob', 'alice'] } },
      ],
      pts: 6, more: false,
      receipts: [{ conv_id: 3, user: 'alice', delivered_seq: 9, read_seq: 8 }],
    })]);
    await expect(t.api.getDifference(4)).resolves.toEqual({
      updates: [
        {
          pts: 5, ptsCount: 1, kind: 'message', convId: 3, serverId: 9,
          message: { convId: 3, serverId: 9, serverMsgId: 'm-9', sender: 'alice', body: 'hi 9', ts: 1_700_000_000_009, reactionRev: 4 },
          reactions: [{ userId: 'carol', reactKey: 'heart', count: 2 }],
        },
        { pts: 6, ptsCount: 1, kind: 'member_add', convId: 4, serverId: 0, conv: { convId: 4, kind: 'group', title: null, members: ['bob', 'alice'] } },
      ],
      pts: 6, more: false,
      receipts: [{ convId: 3, user: 'alice', deliveredSeq: 9, readSeq: 8 }],
    });
  });

  it('parses a too_far snapshot: its pts and every conversation head', async () => {
    const t = client([json({ updates: [], pts: 120, more: false, too_far: { pts: 120, convs: [{ conv_id: 1, last_server_id: 40, read_id: 38 }, { conv_id: 2, last_server_id: 0, read_id: 0 }] } })]);
    await expect(t.api.getDifference(0)).resolves.toEqual({
      updates: [], pts: 120, more: false, receipts: [],
      tooFar: { pts: 120, convs: [{ convId: 1, lastServerId: 40, readId: 38 }, { convId: 2, lastServerId: 0, readId: 0 }] },
    });
  });

  it('refuses a page whose update is missing pts', async () => {
    const t = client([json({ updates: [{ pts_count: 1, kind: 'message', conv_id: 1 }], pts: 1, more: false })]);
    await expect(t.api.getDifference(0)).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('401 ends the session; 503 and a dropped socket are retryable', async () => {
    const t = client([json({ code: 'forbidden' }, 401), json({ code: 'retry' }, 503), () => { throw new TypeError('socket hang up'); }]);
    await expect(t.api.getDifference(1)).rejects.toEqual(new DifferenceError('session_ended', 401));
    const e503 = await t.api.getDifference(1).catch((e: unknown) => e);
    expect(e503).toMatchObject({ kind: 'unavailable', retryable: true });
    const dropped = await t.api.getDifference(1).catch((e: unknown) => e);
    expect(dropped).toMatchObject({ kind: 'unavailable', status: null, retryable: true });
  });
});

describe('history over HTTP', () => {
  it('loads the newest page with reactions and reaction_rev, and the receipts', async () => {
    const t = client([json({
      conv_id: 3,
      messages: [wireMessage(3, 1), wireMessage(3, 2, { reactions: [{ user_id: 'bob', react_key: 'like', count: '1' }], reaction_revision: '7' })],
      receipts: [{ conv_id: 3, user: 'alice', delivered_seq: 2, read_seq: 1 }],
    })]);
    const page = await t.api.history(3);
    expect(t.calls[0]!.url).toBe('http://127.0.0.1:8001/history?conv_id=3');
    expect(page).toEqual({
      messages: [
        { convId: 3, serverId: 1, serverMsgId: 'm-1', sender: 'alice', body: 'hi 1', ts: 1_700_000_000_001 },
        { convId: 3, serverId: 2, serverMsgId: 'm-2', sender: 'alice', body: 'hi 2', ts: 1_700_000_000_002, reactionRev: 7 },
      ],
      reactions: [{ convId: 3, serverId: 2, rows: [{ userId: 'bob', reactKey: 'like', count: 1 }], reactionRev: 7 }],
      receipts: [{ user: 'alice', deliveredSeq: 2, readSeq: 1 }],
    });
  });

  it('pages older messages with before', async () => {
    const t = client([json({ conv_id: 3, messages: [] })]);
    await expect(t.api.history(3, 51)).resolves.toEqual({ messages: [], reactions: [], receipts: [] });
    expect(t.calls[0]!.url).toBe('http://127.0.0.1:8001/history?conv_id=3&before=51');
  });

  it('refuses a page for another conversation', async () => {
    const t = client([json({ conv_id: 4, messages: [] })]);
    await expect(t.api.history(3)).rejects.toMatchObject({ kind: 'unavailable' });
  });
});
