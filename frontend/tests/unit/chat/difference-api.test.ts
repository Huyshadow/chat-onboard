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
      receipts: [{ conv_id: 3, user: 'alice', delivered_id: 9, read_id: 8, read_at: 1_700_000_000_500 }],
    })]);
    await expect(t.api.getDifference(4)).resolves.toEqual({
      updates: [
        {
          pts: 5, ptsCount: 1, kind: 'message', convId: 3, serverId: 9,
          message: { convId: 3, serverId: 9, serverMsgId: 'm-9', sender: 'alice', senderDeviceId: 'pc', body: 'hi 9', ts: 1_700_000_000_009, reactionRev: 4 },
          reactions: [{ userId: 'carol', reactKey: 'heart', count: 2 }],
        },
        { pts: 6, ptsCount: 1, kind: 'member_add', convId: 4, serverId: 0, conv: { convId: 4, kind: 'group', title: null, members: ['bob', 'alice'] } },
      ],
      pts: 6, more: false,
      receipts: [{ convId: 3, user: 'alice', deliveredId: 9, readId: 8, readAt: 1_700_000_000_500 }],
    });
  });

  it('parses a too_far snapshot: its pts and every conversation head with its last message time', async () => {
    const t = client([json({ updates: [], pts: 120, more: false, too_far: { pts: 120, convs: [{ conv_id: 1, last_server_id: 40, read_id: 38, last_ts: 1_700_000_000_123 }, { conv_id: 2, last_server_id: 0, read_id: 0, last_ts: 0 }] } })]);
    await expect(t.api.getDifference(0)).resolves.toEqual({
      updates: [], pts: 120, more: false, receipts: [],
      tooFar: { pts: 120, convs: [{ convId: 1, lastServerId: 40, readId: 38, lastTs: 1_700_000_000_123 }, { convId: 2, lastServerId: 0, readId: 0, lastTs: 0 }] },
    });
  });

  it('a too_far head without last_ts (an older server) reads as time 0', async () => {
    const t = client([json({ updates: [], pts: 5, more: false, too_far: { pts: 5, convs: [{ conv_id: 1, last_server_id: 4, read_id: 0 }] } })]);
    await expect(t.api.getDifference(0)).resolves.toMatchObject({ tooFar: { convs: [{ convId: 1, lastServerId: 4, readId: 0, lastTs: 0 }] } });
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

  it('a final error after a more=true page ends that loop: the next call from the same pts is not a continuation', async () => {
    const t = client([json({ updates: [], pts: 50, more: true }), json({ code: 'forbidden' }, 401), json({ updates: [], pts: 50, more: false })]);
    await t.api.getDifference(10);
    await expect(t.api.getDifference(50)).rejects.toMatchObject({ kind: 'session_ended' });
    await t.api.getDifference(50);
    expect(t.calls[1]!.headers['X-Difference-Continue']).toBe('1');
    expect(t.calls[2]!.headers['X-Difference-Continue']).toBeUndefined();
  });

  it('a 429 after a more=true page ends that loop too', async () => {
    const t = client([json({ updates: [], pts: 50, more: true }), limited('1'), json({ updates: [], pts: 50, more: false })]);
    await t.api.getDifference(10);
    await t.api.getDifference(50);
    await t.api.getDifference(50);
    expect(t.calls[2]!.headers['X-Difference-Continue']).toBeUndefined();
  });

  it('a retryable failure keeps the loop: the retry is still a continuation', async () => {
    const t = client([json({ updates: [], pts: 50, more: true }), json({ code: 'retry' }, 503), json({ updates: [], pts: 50, more: false })]);
    await t.api.getDifference(10);
    await expect(t.api.getDifference(50)).rejects.toMatchObject({ kind: 'unavailable' });
    await t.api.getDifference(50);
    expect(t.calls[2]!.headers['X-Difference-Continue']).toBe('1');
  });

  it('reset() drops the continue state, for a fresh queue', async () => {
    const t = client([json({ updates: [], pts: 50, more: true }), json({ updates: [], pts: 50, more: false })]);
    await t.api.getDifference(10);
    t.api.reset();
    await t.api.getDifference(50);
    expect(t.calls[1]!.headers['X-Difference-Continue']).toBeUndefined();
  });

  it('404 is final, not retried', async () => {
    const t = client([json({ code: 'not_found' }, 404)]);
    const err = await t.api.getDifference(1).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'not_found', status: 404, retryable: false });
  });

  it('403 → forbidden, 400 → bad_request, neither retryable', async () => {
    const t = client([json({ code: 'forbidden' }, 403), json({ code: 'bad_request' }, 400)]);
    expect(await t.api.getDifference(1).catch((e: unknown) => e)).toMatchObject({ kind: 'forbidden', status: 403, retryable: false });
    expect(await t.api.getDifference(1).catch((e: unknown) => e)).toMatchObject({ kind: 'bad_request', status: 400, retryable: false });
  });

  it('a token that cannot be had ends the session without a request', async () => {
    const t = client([], async () => { throw new Error('refresh failed'); });
    await expect(t.api.getDifference(1)).rejects.toEqual(new DifferenceError('session_ended', null));
    expect(t.calls).toHaveLength(0);
  });

  it('a request that outlives the timeout is unavailable (retryable)', async () => {
    const api = createDifferenceClient({
      base: 'http://x', user: 'bob', device: 'pc', timeoutMs: 20,
      fetch: ((_: unknown, init?: RequestInit) => new Promise<Response>((_r, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error));
      })) as typeof fetch,
    });
    await expect(api.getDifference(1)).rejects.toMatchObject({ kind: 'unavailable', retryable: true });
  });

  it('a body past the byte cap is refused, not buffered', async () => {
    const big = 'x'.repeat(4 * 1024 * 1024 + 1);
    const t = client([() => new Response(big, { status: 200 })]);
    await expect(t.api.getDifference(1)).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('Retry-After above 60 s is clamped to 60 s', async () => {
    const t = client([limited('120')]);
    await expect(t.api.getDifference(1)).resolves.toEqual({ retryAfterMs: 60_000 });
  });

  it('the caller aborting while the body is read rethrows the abort, not unavailable', async () => {
    const caller = new AbortController();
    const reason = new Error('caller left');
    const fetch = ((_: unknown, init?: RequestInit) => {
      const signal = init!.signal!;
      const body = new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new TextEncoder().encode('{"updates":[')); },
        pull: () => new Promise<void>((_r, reject) => { signal.addEventListener('abort', () => reject(signal.reason as Error)); }),
      });
      return Promise.resolve(new Response(body, { status: 200 }));
    }) as typeof globalThis.fetch;
    const api = createDifferenceClient({ base: 'http://x', user: 'bob', device: 'pc', fetch, signal: caller.signal });
    const pending = api.getDifference(1);
    setTimeout(() => caller.abort(reason), 10);
    await expect(pending).rejects.toBe(reason);
  });
});

describe('history over HTTP', () => {
  it('loads the newest page with reactions and reaction_rev, and the receipts', async () => {
    const t = client([json({
      conv_id: 3,
      messages: [wireMessage(3, 1), wireMessage(3, 2, { reactions: [{ user_id: 'bob', react_key: 'like', count: '1' }], reaction_revision: '7' })],
      receipts: [{ conv_id: 3, user: 'alice', delivered_id: 2, read_id: 1, read_at: 0 }],
    })]);
    const page = await t.api.history(3);
    expect(t.calls[0]!.url).toBe('http://127.0.0.1:8001/history?conv_id=3');
    expect(page).toEqual({
      messages: [
        { convId: 3, serverId: 1, serverMsgId: 'm-1', sender: 'alice', senderDeviceId: 'pc', body: 'hi 1', ts: 1_700_000_000_001 },
        { convId: 3, serverId: 2, serverMsgId: 'm-2', sender: 'alice', senderDeviceId: 'pc', body: 'hi 2', ts: 1_700_000_000_002, reactionRev: 7 },
      ],
      reactions: [{ convId: 3, serverId: 2, rows: [{ userId: 'bob', reactKey: 'like', count: 1 }], reactionRev: 7 }],
      receipts: [{ user: 'alice', deliveredId: 2, readId: 1, readAt: null }],
    });
  });

  it('a message the server already recalled comes marked recalled (G5)', async () => {
    const t = client([json({ conv_id: 3, messages: [wireMessage(3, 1), wireMessage(3, 2, { body: '', recalled: true })] })]);
    const page = await t.api.history(3);
    expect(page.messages.map((m) => m.recalled)).toEqual([undefined, true]);
    expect(page.messages[1]).toMatchObject({ serverId: 2, body: '' });
  });

  it('pages older messages with before', async () => {
    const t = client([json({ conv_id: 3, messages: [] })]);
    await expect(t.api.history(3, 51)).resolves.toEqual({ messages: [], reactions: [], receipts: [] });
    expect(t.calls[0]!.url).toBe('http://127.0.0.1:8001/history?conv_id=3&before=51');
  });

  it('refuses an invalid page', async () => {
    const t = client([json({ conv_id: 3, messages: [{ conv_id: 3, server_id: 'one' }] })]);
    await expect(t.api.history(3)).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('refuses a page for another conversation', async () => {
    const t = client([json({ conv_id: 4, messages: [] })]);
    await expect(t.api.history(3)).rejects.toMatchObject({ kind: 'unavailable' });
  });
});
