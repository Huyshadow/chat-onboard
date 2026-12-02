import { describe, expect, it } from 'vitest';
import { createHttpSink, DEFAULT_OBSERVE_URL, OBSERVE_BATCH_MAX, OBSERVE_BUFFER_CAP } from '../../../src/shared/observe/sink';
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
