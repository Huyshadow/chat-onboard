import { describe, expect, it } from 'vitest';
import { createHttpSink, DEFAULT_OBSERVE_URL, OBSERVE_BATCH_MAX, OBSERVE_BUFFER_CAP, OBSERVE_MAX_ATTEMPTS } from '../../../src/shared/observe/sink';
import { makeEvent, observeFromEnv, observeFromSearch } from '../../../src/shared/observe/event';

const event = (n = 0) => makeEvent('ui.click', { target: `t${n}` }, {});

/** A manual clock for the 1 s batch timer. */
function timers() {
  const pending: { fn: () => void; ms: number; id: number }[] = [];
  let next = 1;
  return {
    set: (fn: () => void, ms: number) => { const id = next++; pending.push({ fn, ms, id }); return id; },
    clear: (id: unknown) => { const at = pending.findIndex((t) => t.id === id); if (at >= 0) pending.splice(at, 1); },
    fire: () => { const t = pending.shift(); t?.fn(); },
    count: () => pending.length,
    pending,
  };
}

interface Post { url: string; body: string; method?: string }
function setup(over: { down?: boolean } = {}) {
  const posts: Post[] = [];
  const warns: { event: string; fields?: object }[] = [];
  const t = timers();
  const state = { down: over.down ?? false };
  const sink = createHttpSink({
    url: 'http://127.0.0.1:7090',
    fetch: (async (url: string, init?: RequestInit) => {
      if (state.down) throw new TypeError('fetch failed');
      posts.push({ url, body: String(init?.body), method: init?.method });
      return new Response(null, { status: 204 });
    }) as typeof fetch,
    setTimer: t.set,
    clearTimer: t.clear,
    warn: (e, fields) => warns.push({ event: e, ...(fields && { fields }) }),
  });
  return { sink, posts, warns, t, state };
}
const flushed = () => new Promise((r) => setTimeout(r, 0));

describe('observe http sink', () => {
  it('batches: nothing goes out until the 1 s timer, then one NDJSON POST to /events', async () => {
    const { sink, posts, t } = setup();
    sink.push(event(1)); sink.push(event(2));
    expect(posts).toHaveLength(0);
    expect(t.pending.map((x) => x.ms)).toEqual([1000]);
    t.fire();
    await flushed();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ url: 'http://127.0.0.1:7090/events', method: 'POST' });
    expect(posts[0]!.body.trim().split('\n').map((l) => JSON.parse(l).target)).toEqual(['t1', 't2']);
    expect(sink.buffered()).toBe(0);
  });

  it('200 events go out at once, in batches of at most 200', async () => {
    const { sink, posts } = setup();
    for (let i = 0; i < OBSERVE_BATCH_MAX; i++) sink.push(event(i));
    await flushed();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body.trim().split('\n')).toHaveLength(OBSERVE_BATCH_MAX);
    expect(sink.buffered()).toBe(0);
  });

  it('collector down: 6,000 emits keep at most 5,000 buffered, ONE warn, never a throw', async () => {
    const { sink, warns, t } = setup({ down: true });
    expect(() => { for (let i = 0; i < 6000; i++) sink.push(event(i)); }).not.toThrow();
    // Each 200th push tried a POST that failed; give them time to fail.
    await flushed(); await flushed();
    expect(sink.buffered()).toBeLessThanOrEqual(OBSERVE_BUFFER_CAP);
    expect(sink.buffered()).toBe(OBSERVE_BUFFER_CAP);
    t.fire();
    await flushed();
    expect(warns.filter((w) => w.event === 'observe.sink_down')).toHaveLength(1);
    expect(warns).toHaveLength(1);
  });

  it('the oldest events are the ones dropped', async () => {
    const { sink, posts, state } = setup({ down: true });
    for (let i = 0; i < OBSERVE_BUFFER_CAP + 10; i++) sink.push(event(i));
    await flushed();
    state.down = false;
    await sink.flush();
    const sent = posts.flatMap((p) => p.body.trim().split('\n').map((l) => JSON.parse(l).target as string));
    expect(sent[0]).toBe('t10');
    expect(sent.at(-1)).toBe(`t${OBSERVE_BUFFER_CAP + 9}`);
  });

  it('one warn per outage: a second outage after a recovery warns again', async () => {
    const { sink, warns, state } = setup({ down: true });
    sink.push(event(1)); await sink.flush(); await sink.flush();
    expect(warns).toHaveLength(1);
    state.down = false;
    await sink.flush();
    expect(sink.buffered()).toBe(0);
    state.down = true;
    sink.push(event(2)); await sink.flush(); await sink.flush();
    expect(warns).toHaveLength(2);
  });

  it('a non-2xx answer counts as down; a fetch that throws synchronously never reaches the caller', async () => {
    const warns: string[] = [];
    const t = timers();
    const sink = createHttpSink({
      url: 'http://127.0.0.1:7090',
      fetch: ((): Promise<Response> => { throw new Error('boom'); }) as unknown as typeof fetch,
      setTimer: t.set, clearTimer: t.clear, warn: (e) => warns.push(e),
    });
    expect(() => { sink.push(event()); }).not.toThrow();
    await expect(sink.flush()).resolves.toBeUndefined();
    expect(warns).toEqual(['observe.sink_down']);
    const bad = createHttpSink({
      url: 'http://127.0.0.1:7090', fetch: (async () => new Response('x', { status: 500 })) as typeof fetch,
      setTimer: t.set, clearTimer: t.clear, warn: (e) => warns.push(e),
    });
    bad.push(event()); await bad.flush();
    expect(bad.buffered()).toBe(1);
    expect(warns).toHaveLength(2);
  });

  it('dispose sends what is left and stops the timer', async () => {
    const { sink, posts, t } = setup();
    sink.push(event(1));
    await sink.dispose();
    expect(posts).toHaveLength(1);
    expect(t.count()).toBe(0);
    sink.push(event(2));
    expect(t.count()).toBe(0);
  });

  it('the collector url comes from ?observe_url= (web) or CHAT_OBSERVE_URL (desktop), default 127.0.0.1:7090', () => {
    expect(DEFAULT_OBSERVE_URL).toBe('http://127.0.0.1:7090');
    expect(observeFromSearch('?observe=1&observe_url=http%3A%2F%2F127.0.0.1%3A7191')).toEqual({ url: 'http://127.0.0.1:7191' });
    expect(observeFromSearch('?observe=1&run_id=r')).toEqual({ runId: 'r' });
    expect(observeFromEnv({ CHAT_OBSERVE: '1', CHAT_OBSERVE_URL: 'http://127.0.0.1:7191', OKR_RUN_ID: 'r' })).toEqual({ runId: 'r', url: 'http://127.0.0.1:7191' });
    // A url that is not http(s) is ignored: the sink never posts to a scheme the harness did not mean.
    expect(observeFromSearch('?observe=1&observe_url=javascript%3Aalert(1)')).toEqual({});
    expect(observeFromEnv({})).toBeUndefined();
  });
});

describe('observe http sink: a collector that stays away', () => {
  it('stops after OBSERVE_MAX_ATTEMPTS tries of a batch, drops it, and says so once', async () => {
    const warns: { event: string; fields?: object }[] = [];
    let calls = 0;
    const counting = createHttpSink({
      url: 'http://127.0.0.1:7090',
      fetch: (async () => { calls += 1; throw new TypeError('fetch failed'); }) as typeof fetch,
      setTimer: () => 0, clearTimer: () => undefined,
      warn: (e, fields) => warns.push({ event: e, ...(fields && { fields }) }),
    });
    counting.push(event(1)); counting.push(event(2));
    for (let i = 0; i < OBSERVE_MAX_ATTEMPTS + 3; i++) await counting.flush();
    expect(calls).toBe(OBSERVE_MAX_ATTEMPTS);
    expect(counting.buffered()).toBe(0);
    expect(warns.map((w) => w.event)).toEqual(['observe.sink_down', 'observe.sink_dropped']);
    expect(warns[1]!.fields).toMatchObject({ dropped: 2, attempts: OBSERVE_MAX_ATTEMPTS });
  });

  it('after giving up it tries a later event again, and a success ends the outage (a new outage warns again)', async () => {
    const warns: string[] = [];
    let up = false;
    const posted: string[] = [];
    const sink = createHttpSink({
      url: 'http://127.0.0.1:7090',
      fetch: (async (_u: string, init?: RequestInit) => { if (!up) throw new TypeError('fetch failed'); posted.push(String(init?.body)); return new Response(null, { status: 204 }); }) as typeof fetch,
      setTimer: () => 0, clearTimer: () => undefined, warn: (e) => warns.push(e),
    });
    sink.push(event(1));
    for (let i = 0; i < OBSERVE_MAX_ATTEMPTS; i++) await sink.flush();
    expect(sink.buffered()).toBe(0);
    up = true;
    sink.push(event(2)); await sink.flush();
    expect(posted).toHaveLength(1);
    up = false;
    sink.push(event(3));
    for (let i = 0; i < OBSERVE_MAX_ATTEMPTS; i++) await sink.flush();
    expect(warns).toEqual(['observe.sink_down', 'observe.sink_dropped', 'observe.sink_down', 'observe.sink_dropped']);
  });

  it.each([400, 404, 413])('a permanent %i drops the batch at once, without a retry, and warns once', async (status) => {
    const warns: { event: string; fields?: object }[] = [];
    let calls = 0;
    const sink = createHttpSink({
      url: 'http://127.0.0.1:7090',
      fetch: (async () => { calls += 1; return new Response('no', { status }); }) as typeof fetch,
      setTimer: () => 0, clearTimer: () => undefined, warn: (e, fields) => warns.push({ event: e, ...(fields && { fields }) }),
    });
    sink.push(event(1)); await sink.flush();
    sink.push(event(2)); await sink.flush();
    expect(calls).toBe(2); // one try per batch
    expect(sink.buffered()).toBe(0);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ event: 'observe.sink_rejected', fields: { status } });
  });

  it.each([408, 429, 500, 503])('a %i is not permanent: the batch stays for a retry', async (status) => {
    const sink = createHttpSink({
      url: 'http://127.0.0.1:7090', fetch: (async () => new Response('x', { status })) as typeof fetch,
      setTimer: () => 0, clearTimer: () => undefined, warn: () => undefined,
    });
    sink.push(event(1)); await sink.flush();
    expect(sink.buffered()).toBe(1);
  });
});

describe('observe http sink: one drain at a time', () => {
  it('a flush called while an earlier chained drain is still running waits for it', async () => {
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    const gates: ((r: Response | Error) => void)[] = [];
    const sink = createHttpSink({
      url: 'http://127.0.0.1:7090',
      fetch: (() => new Promise<Response>((resolve, reject) => {
        calls += 1; active += 1; maxActive = Math.max(maxActive, active);
        gates.push((r) => { active -= 1; if (r instanceof Error) reject(r); else resolve(r); });
      })) as typeof fetch,
      setTimer: () => 0, clearTimer: () => undefined, warn: () => undefined,
    });
    sink.push(event(1));
    const p1 = sink.flush(); // fetch 1 is in flight
    await flushed();
    const p2 = sink.flush(); // chained behind it
    gates.shift()!(new TypeError('fetch failed')); // fetch 1 fails: the first drain ends with the event still buffered
    await flushed();
    expect(calls).toBe(2); // the second drain is now in flight
    sink.push(event(2));
    const p3 = sink.flush(); // must wait for the second drain, not start a third
    await flushed();
    expect(calls).toBe(2);
    expect(maxActive).toBe(1);
    // Answer everything that is still in flight, one at a time.
    for (let i = 0; i < 5; i++) { gates.shift()?.(new Response(null, { status: 204 })); await flushed(); }
    await Promise.all([p1, p2, p3]);
    expect(maxActive).toBe(1);
    expect(sink.buffered()).toBe(0);
  });
});

describe('observe http sink: leaving the page', () => {
  it('flushNow hands the buffered events to the beacon in one body and empties the buffer', () => {
    const sent: { url: string; body: string }[] = [];
    const sink = createHttpSink({
      url: 'http://127.0.0.1:7090', beacon: (url, body) => (sent.push({ url, body }), true),
      fetch: (async () => { throw new Error('no network call'); }) as typeof fetch, setTimer: () => 0, clearTimer: () => undefined, warn: () => undefined,
    });
    sink.push(event(1)); sink.push(event(2));
    sink.flushNow();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe('http://127.0.0.1:7090/events');
    expect(sent[0]!.body.trim().split('\n').map((l) => JSON.parse(l).target)).toEqual(['t1', 't2']);
    expect(sink.buffered()).toBe(0);
    sink.flushNow();
    expect(sent).toHaveLength(1);
  });

  it('a beacon the browser refuses falls back to a keepalive fetch; a body over the beacon size goes in parts', async () => {
    const beacons: string[] = [];
    const keepalive: { keepalive?: boolean; body: string }[] = [];
    const sink = createHttpSink({
      url: 'http://127.0.0.1:7090', beacon: (_u, body) => { beacons.push(body); return beacons.length > 1; },
      fetch: (async (_u: string, init?: RequestInit) => { keepalive.push({ keepalive: init?.keepalive, body: String(init?.body) }); return new Response(null, { status: 204 }); }) as typeof fetch,
      setTimer: () => 0, clearTimer: () => undefined, warn: () => undefined,
    });
    const big = (n: number) => makeEvent('ui.click', { target: 'x'.repeat(30_000), n }, {});
    for (let i = 0; i < 4; i++) sink.push(big(i));
    sink.flushNow();
    await flushed();
    expect(beacons.length).toBeGreaterThan(1);
    expect(keepalive).toEqual([{ keepalive: true, body: beacons[0]! }]);
    expect(beacons.every((b) => b.length <= 64_000)).toBe(true);
    expect(sink.buffered()).toBe(0);
  });
});

describe('observe http sink: observe.refused', () => {
  const refusing = (status: number, extra: { onRefused?: (i: { status: number; dropped: number }) => void } = {}) => {
    let calls = 0;
    const warns: string[] = [];
    const refused: { status: number; dropped: number }[] = [];
    const sink = createHttpSink({
      url: 'http://127.0.0.1:7090',
      fetch: (async () => { calls += 1; return new Response('no', { status }); }) as typeof fetch,
      setTimer: () => 0, clearTimer: () => undefined, warn: (e) => warns.push(e),
      onRefused: extra.onRefused ?? ((i) => refused.push(i)),
    });
    return { sink, warns, refused, calls: () => calls };
  };

  it('a 413 reports the status and the dropped event count, every time, and is not retried', async () => {
    const { sink, warns, refused, calls } = refusing(413);
    for (let i = 0; i < 3; i++) sink.push(event(i));
    await sink.flush();
    sink.push(event(9));
    await sink.flush();
    expect(refused).toEqual([{ status: 413, dropped: 3 }, { status: 413, dropped: 1 }]);
    expect(calls()).toBe(2); // one try per batch: no retry
    expect(sink.buffered()).toBe(0);
    expect(warns).toEqual(['observe.sink_rejected']); // the once-per-outage warning is unchanged
  });

  it('a retryable answer (500, 429) is not a refusal: it keeps its retry cap and reports nothing', async () => {
    for (const status of [500, 429]) {
      const { sink, refused, calls } = refusing(status);
      sink.push(event(1));
      for (let i = 0; i < OBSERVE_MAX_ATTEMPTS; i++) await sink.flush();
      expect(calls()).toBe(OBSERVE_MAX_ATTEMPTS);
      expect(refused).toEqual([]);
      expect(sink.buffered()).toBe(0); // dropped after the cap, as before
    }
  });

  it('a batch made only of observe.refused events is not reported again (the report must not feed itself)', async () => {
    const { sink, refused } = refusing(400);
    sink.push(makeEvent('observe.refused', { status: 413, dropped: 3 }, {}));
    await sink.flush();
    expect(refused).toEqual([]);
  });

  it('a throwing onRefused never reaches the caller', async () => {
    const { sink } = refusing(400, { onRefused: () => { throw new Error('boom'); } });
    sink.push(event(1));
    await expect(sink.flush()).resolves.toBeUndefined();
    expect(sink.buffered()).toBe(0);
  });
});

