// react asset sync, Task 7: the priority download queue of the react catalogue.
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPartQueue, defaultBackoffMs, type PartQueueDeps } from '../../../src/chat/application/reactions/part-queue';
import type { ReactPartName, ReactPartRef } from '../../../src/shared/domain/chat-domain';
import { noopObserver, type ReactObserver } from '../../../src/shared/observe/event';

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const text = (s: string) => new TextEncoder().encode(s);
const PNG = (n: number) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const lottie = (n: number) => text(JSON.stringify({ v: '5.7.0', fr: 60, ip: 0, op: 90 + n, layers: [] }));

/** One part's bytes and its catalogue ref (media id `m<n>`). */
function part(n: number, name: ReactPartName = 'idle') {
  const body = name === 'idle' ? PNG(n) : lottie(n);
  const ref: ReactPartRef = { mediaId: `m${n}`, sha256: sha(body), bytes: body.byteLength };
  return { body, ref, name };
}

type Entry = { level: string; event: string; [k: string]: unknown };

function setup(over: Partial<PartQueueDeps> & { bodies?: Map<string, Uint8Array>; holdFetch?: boolean } = {}) {
  const lines: Entry[] = [];
  const log: PartQueueDeps['log'] = {
    debug: (event, f) => lines.push({ level: 'debug', event, ...f }),
    info: (event, f) => lines.push({ level: 'info', event, ...f }),
    warn: (event, f) => lines.push({ level: 'warn', event, ...f }),
  };
  const seen: { event: string; [k: string]: unknown }[] = [];
  const observe: ReactObserver = { emit: (event, fields) => seen.push({ event, ...fields }) };
  const bodies = over.bodies ?? new Map<string, Uint8Array>();
  const started: string[] = [];
  const release = new Map<string, () => void>();
  let active = 0;
  let peak = 0;
  const fetchPart = vi.fn(async (mediaId: string, _max: number) => {
    started.push(mediaId);
    active++;
    peak = Math.max(peak, active);
    try {
      if (over.holdFetch) await new Promise<void>((resolve) => release.set(mediaId, resolve));
      const body = bodies.get(mediaId);
      if (!body) throw Object.assign(new Error('nope'), { status: 503, retryable: true });
      return body;
    } finally {
      active--;
    }
  });
  const disk = new Set<string>();
  const files: PartQueueDeps['files'] = {
    has: vi.fn(async (s: string) => disk.has(s)),
    save: vi.fn(async (s: string, _b: Uint8Array) => { disk.add(s); return `r/${s}`; }),
    url: (p) => `media://${p}`,
    text: async () => '',
  };
  const setReactPart = vi.fn(async (_k: string, _r: number, _p: ReactPartName, _l: string) => true);
  let online = true;
  const onlineCbs = new Set<() => void>();
  const saved: string[] = [];
  const queue = createPartQueue({
    fetch: fetchPart,
    files,
    store: { setReactPart },
    online: () => online,
    onOnline: (cb) => { onlineCbs.add(cb); return () => onlineCbs.delete(cb); },
    log,
    observe,
    onSaved: (k) => saved.push(k),
    // The full wait of each retry (no jitter) unless a test says otherwise.
    random: () => 1,
    ...over,
  });
  return {
    queue, lines, seen, bodies, fetchPart, started, release, files, disk, setReactPart, saved,
    peak: () => peak,
    setOnline(v: boolean) { online = v; },
    fireOnline() { for (const cb of [...onlineCbs]) cb(); },
    events: (name: string) => lines.filter((l) => l.event === name),
    observed: (name: string) => seen.filter((l) => l.event === name),
  };
}

/** Lets promises and the queue's one-tick pump run (timers are fake). */
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('part queue', () => {
  it('high before low', async () => {
    const t = setup({ concurrency: 1 });
    const parts = [part(1, 'hover'), part(2, 'idle'), part(3, 'center'), part(4, 'idle')];
    for (const p of parts) t.bodies.set(p.ref.mediaId, p.body);
    t.queue.enqueue('a', 1, 'hover', parts[0]!.ref, 'low');
    t.queue.enqueue('a', 1, 'idle', parts[1]!.ref, 'high');
    t.queue.enqueue('b', 1, 'center', parts[2]!.ref, 'low');
    t.queue.enqueue('b', 1, 'idle', parts[3]!.ref, 'high');
    await t.queue.settled();
    expect(t.started).toEqual(['m2', 'm4', 'm1', 'm3']);
  });

  it('runs 8 at once by default', async () => {
    const t = setup({ holdFetch: true });
    for (let n = 1; n <= 10; n++) {
      const p = part(n);
      t.bodies.set(p.ref.mediaId, p.body);
      t.queue.enqueue(`k${n}`, 1, 'idle', p.ref, 'high');
    }
    await flush();
    expect(t.started).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8']);
    for (let n = 1; n <= 10; n++) { t.release.get(`m${n}`)?.(); await flush(); }
    await t.queue.settled();
  });

  it('never more than 4 at once with 4 slots', async () => {
    const t = setup({ holdFetch: true, concurrency: 4 });
    for (let n = 1; n <= 7; n++) {
      const p = part(n);
      t.bodies.set(p.ref.mediaId, p.body);
      t.queue.enqueue(`k${n}`, 1, 'idle', p.ref, 'high');
    }
    await flush();
    expect(t.started).toEqual(['m1', 'm2', 'm3', 'm4']);
    t.release.get('m1')!();
    await flush();
    expect(t.started).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
    for (const id of ['m2', 'm3', 'm4', 'm5']) { t.release.get(id)?.(); await flush(); }
    for (const id of ['m6', 'm7']) { t.release.get(id)?.(); await flush(); }
    await t.queue.settled();
    expect(t.peak()).toBe(4);
    expect(t.started).toHaveLength(7);
  });

  it('low jobs keep two slots free: with 4 slots and 5 low queued only 2 run, and a long press\'s two parts (high) start together', async () => {
    const t = setup({ holdFetch: true, concurrency: 4 });
    for (let n = 1; n <= 7; n++) {
      const p = part(n);
      t.bodies.set(p.ref.mediaId, p.body);
      if (n <= 5) t.queue.enqueue(`k${n}`, 1, 'idle', p.ref, 'low');
      else t.queue.enqueue('hot', 1, n === 6 ? 'effect' : 'activate', p.ref, 'high');
      if (n === 5) await flush();
    }
    expect(t.started).toEqual(['m1', 'm2']);
    await flush();
    expect(t.started).toEqual(['m1', 'm2', 'm6', 'm7']);
    // A low job finishing lets the next low one in; the high ones still hold their slots.
    t.release.get('m1')!();
    await flush();
    expect(t.started).toEqual(['m1', 'm2', 'm6', 'm7', 'm3']);
    expect(t.peak()).toBe(4);
  });

  it('with 3 slots low jobs use one, leaving two for a long press (a queue of 1 or 2 slots still runs low jobs)', async () => {
    const t = setup({ holdFetch: true, concurrency: 3 });
    for (let n = 1; n <= 3; n++) {
      const p = part(n);
      t.bodies.set(p.ref.mediaId, p.body);
      t.queue.enqueue(`k${n}`, 1, 'idle', p.ref, 'low');
    }
    await flush();
    expect(t.started).toEqual(['m1']);
    t.queue.stop();
  });

  it('a queue of one slot still runs low jobs', async () => {
    const t = setup({ concurrency: 1 });
    const p = part(1);
    t.bodies.set('m1', p.body);
    t.queue.enqueue('a', 1, 'idle', p.ref, 'low');
    await t.queue.settled();
    expect(t.started).toEqual(['m1']);
  });

  it('front() jumps the line', async () => {
    const t = setup({ concurrency: 1 });
    const ps = [1, 2, 3].map((n) => part(n));
    for (const p of ps) t.bodies.set(p.ref.mediaId, p.body);
    ps.forEach((p, i) => t.queue.enqueue(`k${i + 1}`, 1, 'idle', p.ref, 'high'));
    t.queue.front('k3');
    await t.queue.settled();
    expect(t.started).toEqual(['m3', 'm1', 'm2']);
  });

  it('front() does not lift a low job over a high one', async () => {
    const t = setup({ concurrency: 1 });
    const low = part(1, 'hover');
    const high = part(2);
    t.bodies.set('m1', low.body);
    t.bodies.set('m2', high.body);
    t.queue.enqueue('a', 1, 'hover', low.ref, 'low');
    t.queue.enqueue('b', 1, 'idle', high.ref, 'high');
    t.queue.front('a');
    await t.queue.settled();
    expect(t.started).toEqual(['m2', 'm1']);
  });

  it('the same (key, rev, part) is queued once; a higher priority upgrades it', async () => {
    const t = setup({ concurrency: 1 });
    const a = part(1, 'hover');
    const b = part(2);
    t.bodies.set('m1', a.body);
    t.bodies.set('m2', b.body);
    t.queue.enqueue('a', 1, 'hover', a.ref, 'low');
    t.queue.enqueue('b', 1, 'idle', b.ref, 'high');
    t.queue.enqueue('a', 1, 'hover', a.ref, 'low');
    t.queue.enqueue('a', 1, 'hover', a.ref, 'high');
    await t.queue.settled();
    expect(t.started).toEqual(['m1', 'm2']);
    expect(t.setReactPart).toHaveBeenCalledTimes(2);
  });

  it('saves the part, records its path on the row and tells onSaved (react.part_saved, debug)', async () => {
    const t = setup();
    const p = part(1);
    t.bodies.set('m1', p.body);
    t.queue.enqueue('like', 3, 'idle', p.ref, 'high');
    await t.queue.settled();
    expect(t.fetchPart).toHaveBeenCalledWith('m1', p.ref.bytes + 1); // one over, so too_big is detectable
    expect(t.files.save).toHaveBeenCalledWith(p.ref.sha256, p.body);
    expect(t.setReactPart).toHaveBeenCalledWith('like', 3, 'idle', `r/${p.ref.sha256}`);
    expect(t.saved).toEqual(['like']);
    expect(t.events('react.part_saved')).toEqual([
      expect.objectContaining({ level: 'debug', key: 'like', rev: 3, part: 'idle', media_id: 'm1', sha256: p.ref.sha256.slice(0, 12), bytes: p.body.byteLength, skipped_get: false, ms: expect.any(Number) }),
    ]);
    expect(t.lines.filter((l) => l.level !== 'debug')).toEqual([]); // the happy path is silent above debug
  });

  it('an oversized part is asked for one byte over the 10 MB cap at most', async () => {
    const t = setup();
    const p = part(1);
    t.bodies.set('m1', p.body);
    t.queue.enqueue('a', 1, 'idle', { ...p.ref, bytes: 50 * 1024 * 1024 }, 'high');
    await flush();
    expect(t.fetchPart).toHaveBeenCalledWith('m1', 10 * 1024 * 1024 + 1);
    t.queue.stop();
  });

  it('known sha256 skips the GET', async () => {
    const t = setup();
    const p = part(1);
    t.disk.add(p.ref.sha256);
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
    await t.queue.settled();
    expect(t.fetchPart).not.toHaveBeenCalled();
    expect(t.files.save).not.toHaveBeenCalled();
    expect(t.setReactPart).toHaveBeenCalledWith('like', 1, 'idle', `r/${p.ref.sha256}`);
    expect(t.saved).toEqual(['like']);
    expect(t.events('react.part_saved')[0]).toMatchObject({ skipped_get: true, bytes: p.ref.bytes });
  });

  it('sha256 mismatch is dropped: no save, no row write, one react.part_rejected (warn), blocked until the rev changes', async () => {
    const t = setup();
    const p = part(1);
    const wrong = p.body.slice();
    wrong[wrong.length - 1] = 0xff;
    t.bodies.set('m1', wrong);
    t.queue.enqueue('like', 2, 'idle', p.ref, 'high');
    await flush();
    expect(t.files.save).not.toHaveBeenCalled();
    expect(t.setReactPart).not.toHaveBeenCalled();
    expect(t.saved).toEqual([]);
    expect(t.events('react.part_rejected')).toEqual([
      expect.objectContaining({ level: 'warn', key: 'like', rev: 2, part: 'idle', reason: 'sha256', bytes: wrong.byteLength, media_id: 'm1', sha256: p.ref.sha256.slice(0, 12) }),
    ]);
    // Bad bytes do not change by asking again: no retry timer, and the same rev is not asked for again.
    expect(vi.getTimerCount()).toBe(0);
    t.bodies.set('m1', p.body);
    t.queue.enqueue('like', 2, 'idle', p.ref, 'high');
    await t.queue.settled();
    expect(t.fetchPart).toHaveBeenCalledTimes(1);
    expect(t.events('react.part_skipped')).toEqual([expect.objectContaining({ level: 'debug', key: 'like', rev: 2, part: 'idle', why: 'blocked' })]);
    // A new rev (the vendor fixed it) is a new part.
    t.queue.enqueue('like', 3, 'idle', p.ref, 'high');
    await t.queue.settled();
    expect(t.fetchPart).toHaveBeenCalledTimes(2);
    expect(t.saved).toEqual(['like']);
  });

  it('too big and wrong format are rejected with their reason (size | format)', async () => {
    const t = setup();
    const big = part(1);
    t.bodies.set('m1', new Uint8Array([...big.body, 0]));
    const notLottie = text('{"nope":1}');
    t.bodies.set('m2', notLottie);
    t.queue.enqueue('a', 1, 'idle', big.ref, 'high');
    t.queue.enqueue('b', 1, 'hover', { mediaId: 'm2', sha256: sha(notLottie), bytes: notLottie.byteLength }, 'low');
    await flush();
    expect(t.events('react.part_rejected').map((e) => [e.key, e.reason])).toEqual([['a', 'size'], ['b', 'format']]);
    expect(t.events('react.part_rejected')[0]).toMatchObject({ bytes: big.body.byteLength + 1 });
    expect(t.setReactPart).not.toHaveBeenCalled();
    t.queue.stop();
  });

  it('a network failure retries with 1 s, 2 s, 4 s ... (react.part_failed: info, warn after the 3rd attempt)', async () => {
    const t = setup();
    const p = part(1);
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high'); // the server has no body: 503
    await flush();
    expect(t.events('react.part_failed')).toEqual([expect.objectContaining({ level: 'info', key: 'like', rev: 1, part: 'idle', status: 503, attempt: 1, retry_ms: 1000 })]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.events('react.part_failed')[1]).toMatchObject({ level: 'info', attempt: 2, retry_ms: 2000 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.events('react.part_failed')[2]).toMatchObject({ level: 'info', attempt: 3, retry_ms: 4000 });
    await vi.advanceTimersByTimeAsync(4000);
    expect(t.events('react.part_failed')[3]).toMatchObject({ level: 'warn', attempt: 4, retry_ms: 8000 });
    t.bodies.set('m1', p.body);
    await vi.advanceTimersByTimeAsync(8000);
    await t.queue.settled();
    expect(t.saved).toEqual(['like']);
    t.queue.stop();
  });

  it('the default backoff doubles from 1 s and stops at 60 s', () => {
    expect([1, 2, 3, 6, 7, 20].map(defaultBackoffMs)).toEqual([1000, 2000, 4000, 32000, 60000, 60000]);
  });

  it('a 4xx (not retryable) is dropped without a retry timer and blocked until the rev changes', async () => {
    const t = setup({ holdFetch: false });
    t.fetchPart.mockRejectedValueOnce(Object.assign(new Error('gone'), { status: 404, retryable: false }));
    const p = part(1);
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
    await flush();
    expect(t.events('react.part_failed')).toEqual([expect.objectContaining({ status: 404, attempt: 1, retry_ms: null })]);
    expect(vi.getTimerCount()).toBe(0);
    // The same rev asked for again (a pill re-rendering) sends nothing; a new rev does.
    t.bodies.set('m1', p.body);
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
    await t.queue.settled();
    expect(t.fetchPart).toHaveBeenCalledTimes(1);
    t.queue.enqueue('like', 2, 'idle', p.ref, 'high');
    await t.queue.settled();
    expect(t.saved).toEqual(['like']);
  });

  it('a retry waits a random share of its backoff (full jitter)', async () => {
    const t = setup({ random: () => 0.25 });
    const p = part(1);
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
    await flush();
    expect(t.events('react.part_failed')[0]).toMatchObject({ attempt: 1, retry_ms: 250 });
    await vi.advanceTimersByTimeAsync(249);
    expect(t.fetchPart).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.fetchPart).toHaveBeenCalledTimes(2);
    t.queue.stop();
  });

  it('the 5th failure drops the part for a 5 min cooldown (react.part_failed warn, gave_up); asked for meanwhile, nothing is sent', async () => {
    const t = setup({ random: () => 0.5 });
    const p = part(1);
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
    await flush();
    for (const ms of [500, 1000, 2000, 4000]) await vi.advanceTimersByTimeAsync(ms);
    expect(t.fetchPart).toHaveBeenCalledTimes(5);
    expect(t.events('react.part_failed').at(-1)).toMatchObject({ level: 'warn', attempt: 5, retry_ms: null, gave_up: true, cooldown_ms: 300_000 });
    expect(vi.getTimerCount()).toBe(0);
    t.bodies.set('m1', p.body);
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
    await t.queue.settled();
    expect(t.fetchPart).toHaveBeenCalledTimes(5);
    expect(t.events('react.part_skipped')).toEqual([expect.objectContaining({ why: 'cooldown' })]);
    // 5 min later (x 0.8 to 1.2; random 0.5 is exactly 5 min) it may be asked for again, with fresh tries.
    await vi.advanceTimersByTimeAsync(300_000);
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
    await t.queue.settled();
    expect(t.saved).toEqual(['like']);
  });

  it('Retry-After pauses the whole queue, uses no try, and is capped at 10 min (react.queue_backoff)', async () => {
    const t = setup({ random: () => 0 });
    const a = part(1);
    const b = part(2);
    t.fetchPart.mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 429, retryable: true, retryAfterMs: 30_000 }));
    t.bodies.set('m1', a.body);
    t.bodies.set('m2', b.body);
    t.queue.enqueue('a', 1, 'idle', a.ref, 'high');
    await flush();
    expect(t.events('react.queue_backoff')).toEqual([expect.objectContaining({ level: 'info', status: 429, wait_ms: 30_000, key: 'a' })]);
    expect(t.events('react.part_failed')).toEqual([]);
    t.queue.enqueue('b', 1, 'idle', b.ref, 'high');
    await t.queue.settled();
    expect(t.fetchPart).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(t.fetchPart).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await t.queue.settled();
    expect(t.saved.sort()).toEqual(['a', 'b']);
    // A broken server cannot park the queue for more than 10 min (+ up to 20% jitter).
    const c = part(3);
    const u = setup({ random: () => 1 });
    u.fetchPart.mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 503, retryable: true, retryAfterMs: 86_400_000 }));
    u.bodies.set('m3', c.body);
    u.queue.enqueue('c', 1, 'idle', c.ref, 'high');
    await flush();
    expect(u.events('react.queue_backoff')[0]).toMatchObject({ wait_ms: 720_000 });
    u.queue.stop();
  });

  it('after 3 free Retry-After pauses each further one uses a try, so a server that keeps saying "later" ends in the cooldown', async () => {
    const t = setup({ random: () => 0 });
    const p = part(1);
    t.fetchPart.mockRejectedValue(Object.assign(new Error('busy'), { status: 429, retryable: true, retryAfterMs: 1000 }));
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
    await flush();
    for (let i = 0; i < 2; i++) await vi.advanceTimersByTimeAsync(1000);
    expect(t.fetchPart).toHaveBeenCalledTimes(3);
    expect(t.events('react.part_failed')).toEqual([]);
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(1000);
    expect(t.fetchPart).toHaveBeenCalledTimes(8);
    expect(t.events('react.queue_backoff')).toHaveLength(8);
    expect(t.events('react.part_failed').map((l) => l.attempt)).toEqual([1, 2, 3, 4, 5]);
    expect(t.events('react.part_failed').at(-1)).toMatchObject({ level: 'warn', gave_up: true, cooldown_ms: 240_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.fetchPart).toHaveBeenCalledTimes(8);
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
    await t.queue.settled();
    expect(t.events('react.part_skipped')).toEqual([expect.objectContaining({ why: 'cooldown' })]);
  });

  it('two reacts sharing one file (same sha256) in flight at once: one GET, one save, both rows written', async () => {
    const t = setup({ holdFetch: true });
    const p = part(1, 'hover');
    t.bodies.set('m1', p.body);
    t.bodies.set('m9', p.body);
    t.queue.enqueue('a', 1, 'hover', p.ref, 'high');
    t.queue.enqueue('b', 1, 'hover', { ...p.ref, mediaId: 'm9' }, 'high');
    await flush();
    expect(t.started).toEqual(['m1']);
    t.release.get('m1')!();
    await t.queue.settled();
    expect(t.fetchPart).toHaveBeenCalledTimes(1);
    expect(t.files.save).toHaveBeenCalledTimes(1);
    expect(t.setReactPart).toHaveBeenCalledWith('a', 1, 'hover', `r/${p.ref.sha256}`);
    expect(t.setReactPart).toHaveBeenCalledWith('b', 1, 'hover', `r/${p.ref.sha256}`);
    expect(t.saved.sort()).toEqual(['a', 'b']);
    expect(t.events('react.part_saved').map((l) => l.skipped_get).sort()).toEqual([false, true]);
  });

  it('offline pauses, onOnline resumes', async () => {
    const t = setup();
    const p = part(1);
    t.bodies.set('m1', p.body);
    t.setOnline(false);
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
    await flush();
    expect(t.fetchPart).not.toHaveBeenCalled();
    expect(t.events('react.queue_paused')).toEqual([expect.objectContaining({ level: 'info', pending: 1 })]);
    await t.queue.settled(); // paused counts as settled
    t.setOnline(true);
    t.fireOnline();
    await t.queue.settled();
    expect(t.saved).toEqual(['like']);
    expect(t.events('react.queue_resumed')).toEqual([expect.objectContaining({ level: 'info', pending: 1 })]);
    expect(t.events('react.queue_paused')).toHaveLength(1);
  });

  it('a download that fails because the link dropped is not a part failure: it waits for onOnline', async () => {
    const t = setup();
    const p = part(1);
    t.fetchPart.mockImplementationOnce(async () => { t.setOnline(false); throw new Error('socket closed'); });
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
    await flush();
    expect(t.events('react.part_failed')).toEqual([]);
    expect(t.events('react.queue_paused')).toHaveLength(1);
    t.bodies.set('m1', p.body);
    t.setOnline(true);
    t.fireOnline();
    await t.queue.settled();
    expect(t.saved).toEqual(['like']);
  });

  it('stale rev download writes nothing: setReactPart false → no onSaved, react.part_stale (debug)', async () => {
    const t = setup();
    const p = part(1);
    t.bodies.set('m1', p.body);
    t.setReactPart.mockResolvedValueOnce(false);
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
    await t.queue.settled();
    expect(t.saved).toEqual([]);
    expect(t.events('react.part_saved')).toEqual([]);
    expect(t.events('react.part_stale')).toEqual([{ level: 'debug', event: 'react.part_stale', key: 'like', rev: 1, part: 'idle' }]);
  });

  it('a queued job of an older rev is dropped when the newer rev is enqueued', async () => {
    const t = setup({ concurrency: 1, holdFetch: true });
    const a = part(1);
    const b = part(2);
    const c = part(3);
    for (const p of [a, b, c]) t.bodies.set(p.ref.mediaId, p.body);
    t.queue.enqueue('x', 1, 'idle', a.ref, 'high'); // running
    await flush();
    t.queue.enqueue('y', 1, 'idle', b.ref, 'high'); // queued, replaced below
    t.queue.enqueue('y', 2, 'idle', c.ref, 'high');
    t.release.get('m1')!();
    await flush();
    t.release.get('m3')!();
    await t.queue.settled();
    expect(t.started).toEqual(['m1', 'm3']);
  });

  it('stop() ends the retry timers and ignores late results', async () => {
    const t = setup();
    const p = part(1);
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    t.queue.stop();
    expect(vi.getTimerCount()).toBe(0);
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
    await flush();
    expect(t.fetchPart).toHaveBeenCalledTimes(1);
  });

  it('stop() while a GET is in flight: the late body is not saved and no row is written', async () => {
    const t = setup({ holdFetch: true });
    const p = part(1);
    t.bodies.set('m1', p.body);
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
    await flush();
    t.queue.stop();
    t.release.get('m1')!();
    await flush();
    expect(t.files.save).not.toHaveBeenCalled();
    expect(t.setReactPart).not.toHaveBeenCalled();
    expect(t.events('react.part_failed')).toEqual([]);
  });

  it('stop() while the file is being saved: no row is written', async () => {
    let saved!: () => void;
    const t = setup();
    const p = part(1);
    t.bodies.set('m1', p.body);
    vi.mocked(t.files.save).mockImplementationOnce(async (s) => { await new Promise<void>((r) => { saved = r; }); return `r/${s}`; });
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
    await flush();
    expect(t.files.save).toHaveBeenCalledTimes(1);
    t.queue.stop();
    saved();
    await flush();
    expect(t.setReactPart).not.toHaveBeenCalled();
    expect(t.saved).toEqual([]);
  });

  // Every event also reaches the observer (Loki's `event` label, the live page) with the log line's fields, minus the level.
  describe('observer', () => {
    const fieldsOf = (e: { level: string; event: string; [k: string]: unknown }) => { const { level: _l, ...rest } = e; return rest; };

    it('react.part_saved', async () => {
      const t = setup();
      const p = part(1);
      t.bodies.set('m1', p.body);
      t.queue.enqueue('like', 3, 'idle', p.ref, 'high');
      await t.queue.settled();
      expect(t.observed('react.part_saved')).toEqual([expect.objectContaining({ key: 'like', rev: 3, part: 'idle', media_id: 'm1', sha256: p.ref.sha256.slice(0, 12), bytes: p.body.byteLength, skipped_get: false, ms: expect.any(Number) })]);
      expect(t.observed('react.part_saved')[0]).not.toHaveProperty('level');
    });

    it('react.part_rejected', async () => {
      const t = setup();
      const p = part(1);
      const wrong = p.body.slice();
      wrong[wrong.length - 1] = 0xff;
      t.bodies.set('m1', wrong);
      t.queue.enqueue('like', 2, 'idle', p.ref, 'high');
      await flush();
      expect(t.observed('react.part_rejected')).toEqual([expect.objectContaining({ key: 'like', rev: 2, part: 'idle', reason: 'sha256', bytes: wrong.byteLength, media_id: 'm1' })]);
      t.queue.stop();
    });

    it('react.part_failed', async () => {
      const t = setup();
      t.queue.enqueue('like', 1, 'idle', part(1).ref, 'high');
      await flush();
      expect(t.observed('react.part_failed')).toEqual([expect.objectContaining({ key: 'like', rev: 1, part: 'idle', status: 503, attempt: 1, retry_ms: 1000 })]);
      t.queue.stop();
    });

    it('react.part_stale', async () => {
      const t = setup();
      const p = part(1);
      t.bodies.set('m1', p.body);
      t.setReactPart.mockResolvedValueOnce(false);
      t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
      await t.queue.settled();
      expect(t.observed('react.part_stale')).toEqual([{ event: 'react.part_stale', key: 'like', rev: 1, part: 'idle' }]);
    });

    it('react.queue_paused and react.queue_resumed', async () => {
      const t = setup();
      const p = part(1);
      t.bodies.set('m1', p.body);
      t.setOnline(false);
      t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
      await flush();
      expect(t.observed('react.queue_paused')).toEqual([{ event: 'react.queue_paused', pending: 1 }]);
      t.setOnline(true);
      t.fireOnline();
      await t.queue.settled();
      expect(t.observed('react.queue_resumed')).toEqual([{ event: 'react.queue_resumed', pending: 1 }]);
    });

    it('every observed event matches its log line (same name, same fields)', async () => {
      const t = setup();
      const p = part(1);
      t.bodies.set('m1', p.body);
      t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
      t.queue.enqueue('fail', 1, 'hover', part(2, 'hover').ref, 'low'); // 503
      await flush();
      expect(t.seen.length).toBeGreaterThan(1);
      expect(t.seen).toEqual(t.lines.map(fieldsOf));
      t.queue.stop();
    });
  });

  it('works with noopObserver', async () => {
    const t = setup({ observe: noopObserver });
    const p = part(1);
    t.bodies.set('m1', p.body);
    t.queue.enqueue('like', 1, 'idle', p.ref, 'high');
    await t.queue.settled();
    expect(t.saved).toEqual(['like']);
    expect(t.seen).toEqual([]);
  });
});
