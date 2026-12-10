import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPendingReacts, type PendingReactsStorage } from '../../../src/renderer/features/chat/application/reactions/pending-reacts';
import { createReactLane, REACT_FLUSH_MS } from '../../../src/renderer/features/chat/application/reactions/react-lane';
import { createPageSubmission, MAX_PENDING_PER_CHAT } from '../../../src/renderer/features/chat/application/send/message-submission';
import { createPageObserver } from '../../../src/renderer/features/chat/adapters/page-observer';
import { createReactObserver } from '../../../src/chat/application/reactions/react-observe';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

const memoryStorage = (): PendingReactsStorage => {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
};

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('lane queue counts (the live page\'s react_q)', () => {
  it('pending until the batch goes out, inflight until its ACK, then neither', async () => {
    const clock = createFakeScheduler();
    let n = 0;
    const lane = createReactLane({
      device: 'd1',
      pending: createPendingReacts(memoryStorage(), 'k'),
      now: () => 1_800_000_000_000 + clock.now(), random: () => 0.5, setTimer: clock.schedule,
      transmit: () => true, mine: () => new Set(),
      pull: async () => undefined, overlayChanged: () => undefined, newId: () => `r${++n}`,
    });
    expect(lane.counts()).toEqual({ pending: 0, inflight: 0 });
    lane.tap({ conv: 1, serverId: 100, op: 'add', emoji: '👍' });
    lane.tap({ conv: 1, serverId: 100, op: 'add', emoji: '❤' });
    expect(lane.counts()).toEqual({ pending: 2, inflight: 0 });
    clock.advance(REACT_FLUSH_MS);
    expect(lane.counts()).toEqual({ pending: 0, inflight: 2 });
    lane.onAck({ conv: 1, ids: ['r1', 'r2'], status: 'OK', seqs: [{ clientReactId: 'r1', seq: 100 }, { clientReactId: 'r2', seq: 101 }] });
    expect(lane.counts()).toEqual({ pending: 0, inflight: 0 });
  });
});

describe('ui.send', () => {
  const rows: { event: string; [k: string]: unknown }[] = [];
  const submission = (over: { afterPaint?: boolean; fail?: boolean } = {}) => {
    rows.length = 0;
    let paint: (() => void) | null = null;
    const sub = createPageSubmission<string>({
      observe: { emit: (event, fields) => rows.push({ event, ...fields }) },
      ...(over.afterPaint !== false && { afterPaint: (cb) => { paint = cb; } }),
      dispatch: () => (over.fail ? Promise.reject(new Error('no')) : Promise.resolve('ok')),
    });
    sub.engineReady({ last: 0, serverOffset: 0, unsent: [] });
    return { sub, paint: () => paint?.() };
  };
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

  it('one row per text send: kind, conv_id, len (never the body), q, draw_ms, ack_ms, client_msg_id', async () => {
    const t = submission();
    const r = t.sub.submit({ convId: 5, body: 'hello secret world' });
    expect(r.ok).toBe(true);
    await settle();
    expect(rows).toHaveLength(0); // waits for the paint
    t.paint();
    await settle();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event: 'ui.send', kind: 'text', conv_id: 5, len: 18, q: 0 });
    expect(typeof rows[0]!.draw_ms).toBe('number');
    expect(typeof rows[0]!.ack_ms).toBe('number');
    expect(typeof rows[0]!.client_msg_id).toBe('string');
    expect(JSON.stringify(rows[0])).not.toContain('secret');
  });

  it('q is the chat\'s unsent count before this send; a failed hand-over says failed and has no ack_ms', async () => {
    const t = submission({ afterPaint: false });
    t.sub.sendState(5, 3);
    t.sub.submit({ convId: 5, body: 'x' });
    await settle();
    expect(rows[0]).toMatchObject({ q: 3, len: 1 });
    expect('draw_ms' in rows[0]!).toBe(false);
    const f = submission({ afterPaint: false, fail: true });
    const r = f.sub.submit({ convId: 5, body: 'x' });
    if (r.ok) await r.done.catch(() => undefined);
    await settle();
    expect(rows[0]).toMatchObject({ failed: true });
    expect('ack_ms' in rows[0]!).toBe(false);
  });

  it('counts(): all chats at once, pending (unsent reported + held) and inflight (handed over, not answered)', () => {
    const sub = createPageSubmission<string>({ dispatch: () => new Promise(() => undefined) });
    expect(sub.counts()).toEqual({ pending: 0, inflight: 0 });
    sub.submit({ convId: 1, body: 'a' }); // held: no ENGINE_READY yet
    sub.sendState(2, 4);
    expect(sub.counts()).toEqual({ pending: 5, inflight: 0 });
    sub.engineReady({ last: 0, serverOffset: 0, unsent: [] });
    expect(sub.counts().inflight).toBe(1);
    expect(MAX_PENDING_PER_CHAT).toBe(50);
  });

  it('a send refused as too fast: react.refused {conv_id, op_ids: [], reason: too_fast, retry_after_ms: 0, q}', () => {
    const t = submission({ afterPaint: false });
    t.sub.sendState(5, MAX_PENDING_PER_CHAT);
    expect(t.sub.submit({ convId: 5, body: 'secret' })).toEqual({ ok: false, reason: 'too_fast' });
    expect(rows.filter((r) => r.event === 'react.refused')).toEqual([
      { event: 'react.refused', conv_id: 5, op_ids: [], reason: 'too_fast', retry_after_ms: 0, q: MAX_PENDING_PER_CHAT },
    ]);
    expect(JSON.stringify(rows)).not.toContain('secret');
  });

  it('a file pick refused as too fast is the same row', () => {
    const t = submission({ afterPaint: false });
    t.sub.sendState(7, MAX_PENDING_PER_CHAT + 2);
    expect(t.sub.reserve(7)).toEqual({ ok: false, reason: 'too_fast' });
    expect(rows.filter((r) => r.event === 'react.refused')).toEqual([
      { event: 'react.refused', conv_id: 7, op_ids: [], reason: 'too_fast', retry_after_ms: 0, q: MAX_PENDING_PER_CHAT + 2 },
    ]);
  });

  it('without an observer nothing is emitted and nothing breaks', async () => {
    const sub = createPageSubmission<string>({ dispatch: () => Promise.resolve('ok') });
    sub.engineReady({ last: 0, serverOffset: 0, unsent: [] });
    const r = sub.submit({ convId: 1, body: 'a' });
    expect(r.ok).toBe(true);
    if (r.ok) await expect(r.done).resolves.toBeDefined();
  });
});

describe('observer to the collector', () => {
  it('the chat process observer sends each event to the log and to the sink', () => {
    const logged: unknown[] = [];
    const sunk: { event: string; run_id?: string }[] = [];
    const obs = createReactObserver({ log: { debug: (_e, f) => logged.push(f) }, user: () => 'alice', device: 'desktop-alice', runId: 'r1', sink: (e) => sunk.push(e) });
    obs.emit('react.tap', { op_id: 'a' });
    expect(logged).toHaveLength(1);
    expect(sunk).toMatchObject([{ event: 'react.tap', run_id: 'r1' }]);
  });

  it('observing off: the page builds no observer, starts no sampler and never fetches', () => {
    const fetched = vi.fn();
    vi.stubGlobal('fetch', fetched);
    vi.useFakeTimers();
    const page = createPageObserver('');
    expect(page.observe).toBeUndefined();
    vi.advanceTimersByTime(10_000);
    expect(fetched).not.toHaveBeenCalled();
  });

  it('observing on: an event is POSTed to ?observe_url= within a second, as NDJSON with the run id', async () => {
    const fetched = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetched);
    vi.stubGlobal('console', { ...console, debug: () => undefined });
    vi.useFakeTimers();
    const page = createPageObserver('?observe=1&run_id=r9&observe_url=http%3A%2F%2F127.0.0.1%3A7191');
    page.identity({ user: 'alice', device: 'web-alice' });
    page.observe!.emit('react.tap', { op_id: 'a' });
    expect(fetched).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetched).toHaveBeenCalledTimes(1);
    const [url, init] = fetched.mock.calls[0] as unknown as [string, { body: string }];
    expect(url).toBe('http://127.0.0.1:7191/events');
    expect(JSON.parse(init.body.trim())).toMatchObject({ event: 'react.tap', run_id: 'r9', device_id: 'web-alice', op_id: 'a' });
  });
});

describe('the page sink on pagehide', () => {
  const rig = (search: string | undefined) => {
    const listeners = new Map<string, () => void>();
    const target = { addEventListener: (type: string, fn: () => void) => { listeners.set(type, fn); } };
    const beacons: { url: string; body: string }[] = [];
    const observer = createPageObserver(search, {
      target,
      sink: { beacon: (url, body) => (beacons.push({ url, body }), true), fetch: (async () => new Response(null, { status: 204 })) as typeof fetch, setTimer: () => 0, clearTimer: () => undefined, warn: () => undefined },
    });
    return { observer, listeners, beacons };
  };

  it('hands the events still buffered to the beacon when the page is hidden, so a reload does not lose them', () => {
    vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const { observer, listeners, beacons } = rig('?observe=1&run_id=r1&observe_url=http%3A%2F%2F127.0.0.1%3A7191');
    observer.observe!.emit('react.tap', { op_id: 'r1' });
    expect(beacons).toHaveLength(0);
    listeners.get('pagehide')!();
    expect(beacons).toHaveLength(1);
    expect(beacons[0]!.url).toBe('http://127.0.0.1:7191/events');
    expect(JSON.parse(beacons[0]!.body.trim())).toMatchObject({ event: 'react.tap', op_id: 'r1', run_id: 'r1' });
  });

  it('listens for nothing when observing is off', () => {
    const { observer, listeners } = rig('');
    expect(observer.observe).toBeUndefined();
    expect(listeners.size).toBe(0);
  });
});

describe('the page observer watches uncaught errors', () => {
  const rig = (search: string | undefined) => {
    const listeners = new Map<string, (e: unknown) => void>();
    const errors = { addEventListener: (type: string, fn: (e: unknown) => void) => { listeners.set(type, fn); }, removeEventListener: () => undefined };
    const sunk: { event: string; [k: string]: unknown }[] = [];
    const observer = createPageObserver(search, {
      errors: errors as never,
      sink: { beacon: () => true, fetch: (async () => new Response(null, { status: 204 })) as typeof fetch, setTimer: () => 0, clearTimer: () => undefined, warn: () => undefined },
    });
    return { observer, listeners, sunk };
  };

  it('on: a window error becomes an `error` event of the page; off: nothing is listened to', () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const off = rig('');
    expect(off.listeners.size).toBe(0);
    const on = rig('?observe=1&run_id=r1');
    expect([...on.listeners.keys()].sort()).toEqual(['error', 'unhandledrejection']);
    on.listeners.get('error')!({ error: Object.assign(new Error('secret words'), { stack: 'Error: secret words\n    at f (a.js:1:1)' }) });
    const line = JSON.parse(String(debug.mock.calls.at(-1)![0])) as Record<string, unknown>;
    expect(line).toMatchObject({ obs_event: 'error', type: 'window_error', component: 'renderer', retryable: false });
    expect(JSON.stringify(line)).not.toContain('secret words');
    debug.mockRestore();
  });
});
