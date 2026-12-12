import { describe, expect, it } from 'vitest';
import { createReactLogClient } from '../../../src/chat/adapters/server/react-log-api';
import { ReactsError } from '../../../src/chat/adapters/server/reacts-api';

// GET /reacts/log (protocol v11): the rows of a chat's react log after `since`, as the core answers them.

function fakeFetch(answer: () => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer(); }) as unknown as typeof globalThis.fetch;
  return { calls, fetch, api: createReactLogClient({ base: 'http://core', user: 'bob', device: 'pc', fetch, token: async () => 'tok' }) };
}
const reply = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const row = (seq: number, extra: Record<string, unknown> = {}) => ({ seq, msg: 901, user: 'alice', key: '👍', op: 'add', amount: 1, at: '2026-12-03T09:59:00Z', ...extra });

describe('createReactLogClient', () => {
  it('GETs /reacts/log with conv, since and limit (500 by default) and the device token', async () => {
    const t = fakeFetch(reply({ status: 'OK', rows: [], last_seq: 0, log_start_seq: 1, more: false }));
    await t.api.log(7, 0);
    await t.api.log(7, 120, 50);
    expect(t.calls.map((c) => [c.url, c.init.method])).toEqual([
      ['http://core/reacts/log?conv=7&since=0&limit=500', 'GET'],
      ['http://core/reacts/log?conv=7&since=120&limit=50', 'GET'],
    ]);
    const headers = t.calls[0]!.init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer tok');
  });

  it('parses the Task 3 JSON: rows with seq, msg, user, key, op, amount and at, then last_seq, log_start_seq and more', async () => {
    const t = fakeFetch(reply({
      status: 'OK', rows: [row(98), row(99, { user: 'bob', client_react_id: 'r1' })], last_seq: 99, log_start_seq: 40, more: true,
    }));
    expect(await t.api.log(1, 97)).toEqual({
      status: 'OK',
      rows: [
        { seq: 98, msg: 901, user: 'alice', key: '👍', op: 'add', amount: 1, at: '2026-12-03T09:59:00Z' },
        { seq: 99, msg: 901, user: 'bob', key: '👍', op: 'add', amount: 1, at: '2026-12-03T09:59:00Z', clientReactId: 'r1' },
      ],
      lastSeq: 99, logStartSeq: 40, more: true,
    });
  });

  it('accepts the zero-amount empty-key clear row used when clearing no reactions', async () => {
    const noop = row(100, { key: '', op: 'clear', amount: 0, user: 'bob' });
    const t = fakeFetch(reply({ status: 'OK', rows: [noop], last_seq: 100, log_start_seq: 1, more: false }));
    expect(await t.api.log(1, 99)).toMatchObject({ status: 'OK', rows: [{ seq: 100, key: '', op: 'clear', amount: 0 }] });
  });

  it('a null rows (Go nil slice) is an empty page', async () => {
    const t = fakeFetch(reply({ status: 'OK', rows: null, last_seq: 5, log_start_seq: 1, more: false }));
    expect(await t.api.log(1, 5)).toEqual({ status: 'OK', rows: [], lastSeq: 5, logStartSeq: 1, more: false });
  });

  it('parses RESYNC_REQUIRED and FORBIDDEN', async () => {
    const resync = fakeFetch(reply({ status: 'RESYNC_REQUIRED', since: 2, log_start_seq: 6, last_seq: 10 }));
    expect(await resync.api.log(1, 2)).toEqual({ status: 'RESYNC_REQUIRED', since: 2, logStartSeq: 6, lastSeq: 10 });
    const forbidden = fakeFetch(reply({ status: 'FORBIDDEN' }));
    expect(await forbidden.api.log(1, 0)).toEqual({ status: 'FORBIDDEN' });
  });

  it('rejects a negative amount, an unknown op, a bad time and an unknown status as unavailable', async () => {
    for (const bad of [row(1, { amount: -1 }), row(1, { op: 'toggle' }), row(1, { at: 'yesterday' }), row(0), row(1, { user: '' })]) {
      const t = fakeFetch(reply({ status: 'OK', rows: [bad], last_seq: 1, log_start_seq: 1, more: false }));
      await expect(t.api.log(1, 0), JSON.stringify(bad)).rejects.toMatchObject({ kind: 'unavailable' });
    }
    const odd = fakeFetch(reply({ status: 'NOPE' }));
    await expect(odd.api.log(1, 0)).rejects.toBeInstanceOf(ReactsError);
  });

  it('rejects an empty-key add and a nonzero empty-key clear', async () => {
    for (const bad of [row(1, { key: '', op: 'add', amount: 1 }), row(1, { key: '', op: 'clear', amount: 1 })]) {
      const t = fakeFetch(reply({ status: 'OK', rows: [bad], last_seq: 1, log_start_seq: 1, more: false }));
      await expect(t.api.log(1, 0), JSON.stringify(bad)).rejects.toMatchObject({ kind: 'unavailable' });
    }
  });

  it('maps the HTTP status to the error kind: 401 session ended, 400 bad request, 503 retryable', async () => {
    for (const [status, kind, retryable] of [[401, 'session_ended', false], [400, 'bad_request', false], [503, 'unavailable', true]] as const) {
      const t = fakeFetch(reply({}, status));
      const err = await t.api.log(1, 0).catch((e: unknown) => e);
      expect(err).toMatchObject({ kind, retryable });
    }
  });
});
