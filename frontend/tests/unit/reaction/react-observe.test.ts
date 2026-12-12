import { describe, expect, it } from 'vitest';
import { createObserver, makeEvent, noopObserver, observeFromEnv, observeFromSearch, stripObserveEnv, type ObserveEvent } from '../../../src/shared/observe/event';
import { createReactObserver } from '../../../src/chat/application/reactions/react-observe';
import { createLogger } from '../../../src/platform/logger';
import { FromWorker, ToWorker } from '../../../src/shared/web-worker-protocol';
import { ReactEventWire } from '../../../src/shared/ipc/channels/chat';

// The observer is the test harness's eye on reactions (spec families 1 and 2). It is off unless CHAT_OBSERVE=1 / ?observe=1, and
// an event never carries message text.

const HEX12 = /^[0-9a-f]{12}$/;
const sha12 = async (s: string) => {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 12);
};
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

describe('the envelope', () => {
  it('has the spec fields: event_id, ts_client wall + mono, schema_version 1, and what the context knows', () => {
    const e = makeEvent('react.tap', { op_id: 'r1', msg_id: 7 }, { device_id: 'phone', session_id: 's1', proto_version: 10, run_id: 'run-a', user_hash: 'abc' });
    expect(e.event).toBe('react.tap');
    expect(e.event_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(typeof e.ts_client.wall).toBe('number');
    expect(typeof e.ts_client.mono).toBe('number');
    expect(e.schema_version).toBe(1);
    expect(e).toMatchObject({ op_id: 'r1', msg_id: 7, device_id: 'phone', session_id: 's1', proto_version: 10, run_id: 'run-a', user_hash: 'abc' });
  });

  it('gives each event its own id and leaves out what is undefined', () => {
    const a = makeEvent('x', { conv_id: undefined }, {});
    const b = makeEvent('x', {}, {});
    expect(a.event_id).not.toBe(b.event_id);
    expect('conv_id' in a).toBe(false);
    expect('run_id' in a).toBe(false);
  });
});

describe('createObserver', () => {
  it('hashes the user (first 12 hex of sha256) once the digest is ready; before that user_hash is left out, never awaited', async () => {
    const seen: ObserveEvent[] = [];
    const o = createObserver({ sink: (e) => seen.push(e), who: () => ({ user: 'alice', device: 'phone' }), run_id: 'r9' });
    o.emit('react.tap', { op_id: 'r1' });
    expect(seen[0]!.user_hash).toBeUndefined();
    await settle();
    o.emit('react.tap', { op_id: 'r2' });
    expect(seen[1]!.user_hash).toMatch(HEX12);
    expect(seen[1]!.user_hash).toBe(await sha12('alice'));
    expect(seen[1]).toMatchObject({ device_id: 'phone', run_id: 'r9' });
    expect(JSON.stringify(seen[1])).not.toContain('alice');
  });

  it('keeps one session_id for the observer and follows a changed user', async () => {
    const seen: ObserveEvent[] = [];
    let user = 'alice';
    const o = createObserver({ sink: (e) => seen.push(e), who: () => ({ user }) });
    o.emit('a', {});
    await settle();
    o.emit('b', {});
    user = 'bob';
    o.emit('c', {}); // bob's digest is not ready yet: no user_hash, and no stale alice either
    await settle();
    o.emit('d', {});
    expect(new Set(seen.map((e) => e.session_id)).size).toBe(1);
    expect(seen[1]!.user_hash).toBe(await sha12('alice'));
    expect(seen[2]!.user_hash).toBeUndefined();
    expect(seen[3]!.user_hash).toBe(await sha12('bob'));
  });

  it('a throwing sink never reaches the caller', () => {
    const o = createObserver({ sink: () => { throw new Error('boom'); } });
    expect(() => o.emit('x', {})).not.toThrow();
  });
});

describe('the logger sink', () => {
  it('writes each event at debug as chat.react_obs, keeping the observe event name under obs_event', () => {
    const lines: string[] = [];
    const log = createLogger([(l) => lines.push(l)], { proc: 'chat' });
    const o = createReactObserver({ log, user: () => 'alice', device: 'phone' });
    o.emit('react.tap', { op_id: 'r1', msg_id: 5 });
    const line = JSON.parse(lines[0]!);
    expect(line).toMatchObject({ level: 'debug', event: 'chat.react_obs', obs_event: 'react.tap', op_id: 'r1', msg_id: 5, schema_version: 1, device_id: 'phone' });
  });

  it('is silent at info level (observation is debug only)', () => {
    const lines: string[] = [];
    const log = createLogger([(l) => lines.push(l)], {}, undefined, 'info');
    createReactObserver({ log, user: () => 'alice', device: 'phone' }).emit('react.tap', {});
    expect(lines).toEqual([]);
  });
});

describe('observing is opt-in', () => {
  it('noopObserver does nothing', () => {
    expect(() => noopObserver.emit('react.tap', { op_id: 'x' })).not.toThrow();
  });

  it('?observe=1 turns it on (with an optional run_id); anything else leaves it off', () => {
    expect(observeFromSearch('?observe=1&run_id=run-1')).toEqual({ runId: 'run-1' });
    expect(observeFromSearch('?observe=1')).toEqual({});
    expect(observeFromSearch('?observe=0')).toBeUndefined();
    expect(observeFromSearch('')).toBeUndefined();
    expect(observeFromSearch(undefined)).toBeUndefined();
  });

  it('CHAT_OBSERVE=1 turns it on (OKR_RUN_ID names the run); anything else leaves it off', () => {
    expect(observeFromEnv({ CHAT_OBSERVE: '1', OKR_RUN_ID: 'run-2' })).toEqual({ runId: 'run-2' });
    expect(observeFromEnv({ CHAT_OBSERVE: '1' })).toEqual({});
    expect(observeFromEnv({ CHAT_OBSERVE: '0' })).toBeUndefined();
    expect(observeFromEnv({})).toBeUndefined();
  });

  it('a packaged build never observes, whatever the environment says', () => {
    const env = { CHAT_OBSERVE: '1', OKR_RUN_ID: 'run-2', CHAT_OBSERVE_URL: 'http://127.0.0.1:7090' };
    expect(observeFromEnv(env, true)).toBeUndefined();
    expect(observeFromEnv(env, false)).toMatchObject({ runId: 'run-2' });
  });

  it('the environment a packaged build hands to its chat process has no observe variables left', () => {
    const env = { CHAT_OBSERVE: '1', OKR_RUN_ID: 'run-2', CHAT_OBSERVE_URL: 'http://127.0.0.1:7090', PATH: '/usr/bin', CHAT_SERVER: 'x:1' };
    const clean = stripObserveEnv(env);
    expect(clean).toEqual({ PATH: '/usr/bin', CHAT_SERVER: 'x:1' });
    expect(observeFromEnv(clean)).toBeUndefined();
    expect(env.CHAT_OBSERVE).toBe('1');
  });
});

describe('the web Worker protocol carries the harness switch and the ACK time', () => {
  it('attach takes an optional observe; without it the message is as before', () => {
    expect(ToWorker.safeParse({ type: 'attach', user: 'alice' })).toMatchObject({ success: true, data: { type: 'attach', user: 'alice' } });
    const on = ToWorker.safeParse({ type: 'attach', user: 'alice', observe: { runId: 'run-1' } });
    expect(on.success && on.data.type === 'attach' && on.data.observe).toEqual({ runId: 'run-1' });
  });

  it('a relayed ACK keeps server_ts (and parses without it)', () => {
    const ack = { conv: 1, ids: ['r1'], status: 'OK', seqs: [{ clientReactId: 'r1', seq: 2 }] };
    const withTs = FromWorker.safeParse({ type: 'reactEvent', event: { type: 'ack', ack: { ...ack, server_ts: 1_800_000_000_000 } } });
    expect(withTs.success && withTs.data.type === 'reactEvent' && withTs.data.event.type === 'ack' && 'server_ts' in withTs.data.event.ack && withTs.data.event.ack.server_ts).toBe(1_800_000_000_000);
    expect(FromWorker.safeParse({ type: 'reactEvent', event: { type: 'ack', ack } }).success).toBe(true);
  });

  it('a relayed ACK keeps ack_enqueued_ms, on the desktop relay and the Worker relay alike', () => {
    const ack = { conv: 1, ids: ['r1'], status: 'OK', seqs: [{ clientReactId: 'r1', seq: 2 }], ack_enqueued_ms: 1_800_000_000_050 };
    const viaWorker = FromWorker.safeParse({ type: 'reactEvent', event: { type: 'ack', ack } });
    expect(viaWorker.success && viaWorker.data.type === 'reactEvent' && viaWorker.data.event.type === 'ack' && 'ack_enqueued_ms' in viaWorker.data.event.ack && viaWorker.data.event.ack.ack_enqueued_ms).toBe(1_800_000_000_050);
    const viaIpc = ReactEventWire.safeParse({ type: 'ack', ack });
    expect(viaIpc.success && viaIpc.data.type === 'ack' && 'ack_enqueued_ms' in viaIpc.data.ack && viaIpc.data.ack.ack_enqueued_ms).toBe(1_800_000_000_050);
  });
});

it('the desktop and web relays retain the operation IDs attached to a pulled state', () => {
  const event = { type: 'reactsPulled', conv: 1, msgs: [{
    msg: 2, rev: 5, rows: [{ userId: 'bob', reactKey: 'heart', count: 1 }],
    ownOps: [{ id: 'r1', seq: 5 }],
  }] };
  const message = { type: 'reactEvent', event };
  expect(ReactEventWire.parse(event)).toEqual(event);
  expect(FromWorker.parse(message)).toEqual(message);
});
