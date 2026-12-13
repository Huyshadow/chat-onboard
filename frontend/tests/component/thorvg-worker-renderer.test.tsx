import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ThorvgWorkerRenderer, WORKER_GROW_AT, WORKER_IDLE_MS } from '../../src/renderer/lib/reaction-anim/engines/thorvg-worker-renderer';
import type { PlayRequest, RendererOptions } from '../../src/renderer/lib/reaction-anim/core/renderer';
import type { WorkerRequest } from '../../src/renderer/lib/reaction-anim/core/protocol';

class FakeWorker {
  posted: { msg: WorkerRequest; transfer: Transferable[] }[] = [];
  terminated = false;
  onmessage: ((e: MessageEvent<unknown>) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessageerror: ((e: unknown) => void) | null = null;
  postMessage(msg: WorkerRequest, transfer: Transferable[] = []) { this.posted.push({ msg, transfer }); }
  terminate() { this.terminated = true; }
  reply(data: unknown) { this.onmessage?.({ data } as MessageEvent<unknown>); }
  plays() { return this.posted.filter((p) => p.msg.type === 'play').map((p) => p.msg as Extract<WorkerRequest, { type: 'play' }>); }
  stops() { return this.posted.filter((p) => p.msg.type === 'stop').map((p) => (p.msg as Extract<WorkerRequest, { type: 'stop' }>).id); }
  limits() { return this.posted.filter((p) => p.msg.type === 'limit').map((p) => (p.msg as Extract<WorkerRequest, { type: 'limit' }>).maxLoaded); }
}

// happy-dom has no OffscreenCanvas; the renderer only hands the returned object to postMessage.
type Transfer = (this: HTMLCanvasElement) => unknown;
const proto = HTMLCanvasElement.prototype as unknown as { transferControlToOffscreen?: Transfer };
let original: Transfer | undefined;
let transfer: Transfer;
beforeEach(() => {
  original = proto.transferControlToOffscreen;
  transfer = function () { return { offscreenOf: this }; };
  proto.transferControlToOffscreen = function () { return transfer.call(this); };
});
afterEach(() => {
  proto.transferControlToOffscreen = original;
  document.body.innerHTML = '';
});

function setup(opts: RendererOptions & { poolSize?: number } = {}) {
  const workers: FakeWorker[] = [];
  const log = vi.fn();
  const renderer = new ThorvgWorkerRenderer({
    reducedMotion: () => false,
    dpr: () => 1,
    log,
    makeWorker: () => { const w = new FakeWorker(); workers.push(w); return w as unknown as Worker; },
    ...opts,
  });
  return { renderer, workers, log };
}

function req(over: Partial<PlayRequest> = {}): PlayRequest {
  const host = document.createElement('div');
  document.body.append(host);
  return { host, reactKey: 'like', file: 'center.json', src: '/r/like/center.json', width: 24, height: 24, loop: false, size: 'small', ...over };
}

describe('ThorvgWorkerRenderer', () => {
  it('hands the worker the clip\'s JSON text when the request carries it, and nothing extra when it does not', () => {
    const { renderer, workers } = setup();
    renderer.play(req({ src: 'r/abc', data: '{"v":"5"}' }));
    renderer.play(req());
    const [withData, without] = workers.flatMap((w) => w.plays());
    expect(withData).toMatchObject({ data: '{"v":"5"}' });
    expect(without).not.toHaveProperty('data');
  });

  it('hands the worker a downloaded part as its r/<sha256> name, not a page URL (the worker reads it from Cache Storage)', () => {
    const { renderer, workers } = setup();
    const part = `r/${'a'.repeat(64)}`;
    renderer.play(req({ src: part }));
    expect(workers[0]!.plays()[0]).toMatchObject({ src: part });
  });

  it('mounts a canvas in host, transfers it, css size × dpr', async () => {
    const { renderer, workers } = setup({ dpr: () => 2 });
    const r = req();
    const handle = renderer.play(r)!;
    expect(handle).not.toBeNull();
    const canvases = r.host.querySelectorAll('canvas');
    expect(canvases).toHaveLength(1);
    expect(canvases[0]!.style.width).toBe('24px');
    expect(canvases[0]!.style.height).toBe('24px');
    const [sent] = workers[0]!.posted;
    expect(sent!.msg).toMatchObject({ type: 'play', width: 48, height: 48, dpr: 2, src: new URL('/r/like/center.json', location.href).href, loop: false });
    const offscreen = (sent!.msg as Extract<WorkerRequest, { type: 'play' }>).canvas;
    expect(offscreen).toEqual({ offscreenOf: canvases[0] });
    expect(sent!.transfer).toEqual([offscreen]);

    workers[0]!.reply({ type: 'ended', id: (sent!.msg as Extract<WorkerRequest, { type: 'play' }>).id, frames: 30, ms: 1000 });
    await expect(handle.done).resolves.toEqual({ outcome: 'ended', frames: 30, ms: 1000 });
    expect(r.host.querySelector('canvas')).toBeNull();
  });

  it('the worker\'s draw_ms and max_frame_ms reach the result as drawMs / maxFrameMs (and are absent when it sent none)', async () => {
    const { renderer, workers } = setup();
    const handle = renderer.play(req())!;
    workers[0]!.reply({ type: 'ended', id: workers[0]!.plays()[0]!.id, frames: 60, ms: 1000, draw_ms: 120.5, max_frame_ms: 33.4 });
    await expect(handle.done).resolves.toEqual({ outcome: 'ended', frames: 60, ms: 1000, drawMs: 120.5, maxFrameMs: 33.4 });
  });

  it('every play carries the worker clock (REACTION_WORKER_CLOCK; raf unless set)', () => {
    const raf = setup();
    raf.renderer.play(req());
    expect(raf.workers[0]!.plays()[0]).toMatchObject({ clock: 'raf' });
    const timeout = setup({ workerClock: 'timeout' });
    timeout.renderer.play(req());
    expect(timeout.workers[0]!.plays()[0]).toMatchObject({ clock: 'timeout' });
  });

  it('round-robins across 2 workers, started lazily', () => {
    let started = 0;
    const workers: FakeWorker[] = [];
    const renderer = new ThorvgWorkerRenderer({
      reducedMotion: () => false,
      makeWorker: () => { started++; const w = new FakeWorker(); workers.push(w); return w as unknown as Worker; },
    });
    expect(started).toBe(0);
    renderer.play(req());
    renderer.play(req());
    renderer.play(req());
    expect(started).toBe(2);
    expect(workers[0]!.plays()).toHaveLength(2);
    expect(workers[1]!.plays()).toHaveLength(1);
    // Third play went back to worker 0.
    const ids = [workers[0]!.plays()[0]!.id, workers[1]!.plays()[0]!.id, workers[0]!.plays()[1]!.id];
    expect(new Set(ids).size).toBe(3);
  });

  it('refuses the 41st small play', () => {
    const { renderer } = setup();
    const handles = Array.from({ length: 40 }, () => renderer.play(req()));
    expect(handles.every((h) => h !== null)).toBe(true);
    expect(renderer.play(req())).toBeNull();
    expect(renderer.stats()).toMatchObject({ small: 40, refused: 1 });
  });

  it('new big group stops the running big group', async () => {
    const { renderer, workers } = setup();
    const effect = renderer.play(req({ size: 'big', group: 'g1', file: 'effect.json', width: 240, height: 240 }))!;
    const activate = renderer.play(req({ size: 'big', group: 'g1', file: 'activate.json', width: 240, height: 240 }))!;
    expect(renderer.stats().big).toBe(2);
    const g1Ids = [workers[0]!.plays()[0]!.id, workers[1]!.plays()[0]!.id];

    const next = renderer.play(req({ size: 'big', group: 'g2', file: 'effect.json', width: 240, height: 240 }));
    expect(next).not.toBeNull();
    expect(workers[0]!.stops()).toEqual([g1Ids[0]]);
    expect(workers[1]!.stops()).toEqual([g1Ids[1]]);
    expect(renderer.stats().big).toBe(1);
    workers[0]!.reply({ type: 'ended', id: g1Ids[0], frames: 10, ms: 333 });
    workers[1]!.reply({ type: 'ended', id: g1Ids[1], frames: 11, ms: 366 });
    await expect(effect.done).resolves.toEqual({ outcome: 'stopped', frames: 10, ms: 333 });
    await expect(activate.done).resolves.toEqual({ outcome: 'stopped', frames: 11, ms: 366 });
  });

  it('a small play does not stop a running big one', () => {
    const { renderer, workers } = setup();
    renderer.play(req({ size: 'big', group: 'g1' }));
    renderer.play(req());
    expect(workers.flatMap((w) => w.stops())).toEqual([]);
    expect(renderer.stats()).toMatchObject({ small: 1, big: 1 });
  });

  it('reduced motion → null', () => {
    const { renderer, workers } = setup({ reducedMotion: () => true });
    const r = req();
    expect(renderer.play(r)).toBeNull();
    expect(workers).toHaveLength(0);
    expect(r.host.querySelector('canvas')).toBeNull();
  });

  it('makeWorker throws → null', () => {
    const log = vi.fn();
    const renderer = new ThorvgWorkerRenderer({ reducedMotion: () => false, log, makeWorker: () => { throw new TypeError('worker URL not allowed'); } });
    const r = req();
    expect(renderer.play(r)).toBeNull();
    expect(renderer.play(req())).toBeNull();
    expect(r.host.querySelector('canvas')).toBeNull();
    expect(renderer.stats()).toMatchObject({ small: 0, failed: 2 });
    // Logged once per reason, not per play.
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('the default worker factory is not built yet → null', () => {
    const renderer = new ThorvgWorkerRenderer({ reducedMotion: () => false, log: () => undefined });
    expect(renderer.play(req())).toBeNull();
  });

  it('transferControlToOffscreen throws → null', () => {
    transfer = () => { throw new DOMException('already transferred', 'InvalidStateError'); };
    const { renderer } = setup();
    const r = req();
    expect(renderer.play(r)).toBeNull();
    expect(r.host.querySelector('canvas')).toBeNull();
    expect(renderer.stats().small).toBe(0);
  });

  it('ended/failed resolve done', async () => {
    const { renderer, workers, log } = setup();
    const a = renderer.play(req())!;
    const b = renderer.play(req())!;
    const c = renderer.play(req())!;
    workers[0]!.reply({ type: 'ended', id: workers[0]!.plays()[0]!.id, frames: 12, ms: 400 });
    workers[1]!.reply({ type: 'failed', id: workers[1]!.plays()[0]!.id, reason: 'fetch 404' });
    workers[0]!.reply({ type: 'failed', id: workers[0]!.plays()[1]!.id, reason: 'fetch 404' });
    await expect(a.done).resolves.toEqual({ outcome: 'ended', frames: 12, ms: 400 });
    await expect(b.done).resolves.toMatchObject({ outcome: 'failed' });
    await expect(c.done).resolves.toMatchObject({ outcome: 'failed' });
    expect(renderer.stats()).toMatchObject({ small: 0, failed: 2 });
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('ignores replies that do not parse', () => {
    const { renderer, workers } = setup();
    renderer.play(req());
    workers[0]!.reply({ type: 'ended', id: 'x' });
    workers[0]!.reply(null);
    expect(renderer.stats().small).toBe(1);
  });

  it('worker error fails its plays and is replaced on the next play', async () => {
    const { renderer, workers } = setup();
    const onZero = renderer.play(req())!;
    const onOne = renderer.play(req())!;
    const r = req();
    const onZeroAgain = renderer.play(r)!;
    workers[0]!.onerror?.(new Event('error'));
    await expect(onZero.done).resolves.toMatchObject({ outcome: 'failed' });
    await expect(onZeroAgain.done).resolves.toMatchObject({ outcome: 'failed' });
    expect(r.host.querySelector('canvas')).toBeNull();
    expect(workers[0]!.terminated).toBe(true);
    expect(renderer.stats()).toMatchObject({ small: 1, failed: 2 });

    // Round-robin continues at worker 1, then slot 0 starts a fresh worker.
    renderer.play(req());
    renderer.play(req());
    expect(workers).toHaveLength(3);
    expect(workers[2]!.plays()).toHaveLength(1);
    workers[1]!.reply({ type: 'ended', id: workers[1]!.plays()[0]!.id, frames: 1, ms: 1 });
    await expect(onOne.done).resolves.toMatchObject({ outcome: 'ended' });
  });

  it("stop() resolves 'stopped'", async () => {
    const { renderer, workers } = setup();
    const r = req();
    const handle = renderer.play(r)!;
    handle.stop();
    handle.stop();
    const id = workers[0]!.plays()[0]!.id;
    // Posted once; the canvas and the slot go at once, before the worker answers.
    expect(workers[0]!.stops()).toEqual([id]);
    expect(r.host.querySelector('canvas')).toBeNull();
    expect(renderer.stats().small).toBe(0);
    workers[0]!.reply({ type: 'ended', id, frames: 0, ms: 0 });
    await expect(handle.done).resolves.toMatchObject({ outcome: 'stopped' });
  });

  it("stop resolves with the worker's frames/ms", async () => {
    const { renderer, workers } = setup();
    const handle = renderer.play(req({ loop: true }))!;
    handle.stop();
    workers[0]!.reply({ type: 'ended', id: workers[0]!.plays()[0]!.id, frames: 150, ms: 5000 });
    await expect(handle.done).resolves.toEqual({ outcome: 'stopped', frames: 150, ms: 5000 });
  });

  it('stop falls back to zeros after 1 s without a reply', async () => {
    vi.useFakeTimers();
    try {
      const { renderer } = setup();
      const handle = renderer.play(req({ loop: true }))!;
      let settled = false;
      void handle.done.then(() => { settled = true; });
      handle.stop();
      await vi.advanceTimersByTimeAsync(999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(handle.done).resolves.toEqual({ outcome: 'stopped', frames: 0, ms: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a stopped play resolves zeros when its worker errors before answering', async () => {
    const { renderer, workers } = setup();
    const handle = renderer.play(req())!;
    handle.stop();
    workers[0]!.onerror?.(new Event('error'));
    await expect(handle.done).resolves.toEqual({ outcome: 'stopped', frames: 0, ms: 0 });
    // A stopped play is not counted as a failed one.
    expect(renderer.stats().failed).toBe(0);
  });

  it('unmount releases the slot', async () => {
    const { renderer, workers } = setup();
    const handle = renderer.play(req())!;
    expect(renderer.stats().small).toBe(1);
    handle.stop();
    const id = workers[0]!.plays()[0]!.id;
    workers[0]!.reply({ type: 'ended', id, frames: 5, ms: 100 });
    workers[0]!.reply({ type: 'failed', id: 9999, reason: 'late' });
    workers[0]!.reply({ type: 'ended', id, frames: 6, ms: 120 });
    await expect(handle.done).resolves.toEqual({ outcome: 'stopped', frames: 5, ms: 100 });
    expect(renderer.stats()).toEqual({ small: 0, big: 0, refused: 0, failed: 0, workers: 1, peakWorkers: 1, busy: 0 });
    // The freed slot is usable: 40 more small plays fit.
    expect(Array.from({ length: 40 }, () => renderer.play(req())).every((h) => h !== null)).toBe(true);
  });

  it('dispose stops every play and terminates the workers', async () => {
    // Fake timers: if dispose left the pending stop to the 1 s fallback, `b.done` would never settle.
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { renderer, workers } = setup();
    const a = renderer.play(req())!;
    const b = renderer.play(req())!;
    b.stop();
    renderer.dispose();
    await expect(a.done).resolves.toEqual({ outcome: 'stopped', frames: 0, ms: 0 });
    // A stop still waiting for the worker's answer is settled by dispose, not by the 1 s timer.
    await expect(b.done).resolves.toEqual({ outcome: 'stopped', frames: 0, ms: 0 });
    expect(workers.every((w) => w.terminated)).toBe(true);
    expect(renderer.play(req())).toBeNull();
  });
});

it('posts src resolved against the page URL, not the worker URL', () => {
  const { renderer, workers } = setup();
  renderer.play(req({ src: './assets/reactions/like/center.json' }));
  expect(workers[0]!.plays()[0]!.src).toBe(new URL('./assets/reactions/like/center.json', location.href).href);
});

describe('adaptive pool (maxWorkers above poolSize)', () => {
  const adaptive = (over: { poolSize?: number; maxWorkers?: number } = {}) => setup({ poolSize: 2, maxWorkers: 4, ...over } as RendererOptions & { poolSize?: number });
  const end = (w: FakeWorker, id: number) => w.reply({ type: 'ended', id, frames: 1, ms: 1 });

  it('a new play goes to the least busy worker, not the next in turn', () => {
    const { renderer, workers } = adaptive();
    renderer.play(req());
    renderer.play(req());
    renderer.play(req());
    expect(workers).toHaveLength(2);
    expect(workers.map((w) => w.plays().length)).toEqual([2, 1]);
    // Worker 0's two plays end: the next play goes to worker 0 (0 running) rather than in turn to worker 1 (1 running).
    for (const p of workers[0]!.plays()) end(workers[0]!, p.id);
    renderer.play(req());
    expect(workers.map((w) => w.plays().length)).toEqual([3, 1]);
  });

  it('adds a worker when every worker runs WORKER_GROW_AT plays, up to maxWorkers', () => {
    const { renderer, workers } = adaptive();
    for (let i = 0; i < 2 * WORKER_GROW_AT; i += 1) renderer.play(req());
    expect(workers).toHaveLength(2);
    renderer.play(req());
    expect(workers).toHaveLength(3);
    expect(workers[2]!.plays()).toHaveLength(1);
    for (let i = 0; i < 40; i += 1) renderer.play(req());
    expect(workers).toHaveLength(4);
    expect(renderer.stats()).toMatchObject({ workers: 4, peakWorkers: 4 });
  });

  it('a big play counts as several small ones', () => {
    const { renderer, workers } = adaptive();
    renderer.play(req({ size: 'big', file: 'effect.json', group: 'g1' }));
    renderer.play(req());
    // Worker 0 holds the big play: the next small one goes to worker 1.
    renderer.play(req());
    expect(workers.map((w) => w.plays().length)).toEqual([1, 2]);
  });

  it('an added worker idle for 10 s is stopped; the first poolSize never are', () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { renderer, workers } = adaptive();
    for (let i = 0; i <= 2 * WORKER_GROW_AT; i += 1) renderer.play(req());
    expect(workers).toHaveLength(3);
    for (const w of workers) for (const p of w.plays()) end(w, p.id);
    vi.advanceTimersByTime(WORKER_IDLE_MS - 1_000);
    expect(workers[2]!.terminated).toBe(false);
    vi.advanceTimersByTime(3_000);
    expect(workers[2]!.terminated).toBe(true);
    expect(workers[0]!.terminated || workers[1]!.terminated).toBe(false);
    expect(renderer.stats()).toMatchObject({ workers: 2, peakWorkers: 3 });
  });

  it('a busy added worker is kept', () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { renderer, workers } = adaptive();
    for (let i = 0; i <= 2 * WORKER_GROW_AT; i += 1) renderer.play(req());
    vi.advanceTimersByTime(WORKER_IDLE_MS * 2);
    expect(workers[2]!.terminated).toBe(false);
  });
});

describe('power limits (limit())', () => {
  const adaptive = () => setup({ poolSize: 2, maxWorkers: 4 } as RendererOptions & { poolSize?: number });
  const end = (w: FakeWorker, id: number) => w.reply({ type: 'ended', id, frames: 1, ms: 1 });

  it('a lower small cap refuses new plays past it; the plays running keep going', () => {
    const { renderer } = setup();
    const running = Array.from({ length: 10 }, () => renderer.play(req()));
    renderer.limit({ smallCap: 8, maxLoaded: 24, addWorkers: true });
    expect(renderer.play(req())).toBeNull();
    expect(renderer.stats()).toMatchObject({ small: 10, refused: 1 });
    for (const h of running.slice(0, 3)) h!.stop();
    expect(renderer.play(req())).not.toBeNull();
  });

  it('maxLoaded reaches every running worker once, and each worker started later', () => {
    const { renderer, workers } = setup();
    renderer.play(req());
    renderer.limit({ smallCap: 40, maxLoaded: 6, addWorkers: true });
    renderer.limit({ smallCap: 40, maxLoaded: 6, addWorkers: true });
    expect(workers.map((w) => w.limits())).toEqual([[6]]);
    renderer.play(req());
    expect(workers.map((w) => w.limits())).toEqual([[6], [6]]);
  });

  it('addWorkers off: no worker past the fixed pool, idle added ones stop now, busy ones once idle', () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { renderer, workers } = adaptive();
    for (let i = 0; i <= 3 * WORKER_GROW_AT; i += 1) renderer.play(req());
    expect(workers).toHaveLength(4);
    for (const p of workers[3]!.plays()) end(workers[3]!, p.id);
    renderer.limit({ smallCap: 40, maxLoaded: 24, addWorkers: false });
    expect(workers[3]!.terminated).toBe(true);
    expect(workers[2]!.terminated).toBe(false);
    for (const p of workers[2]!.plays()) end(workers[2]!, p.id);
    vi.advanceTimersByTime(2_000);
    expect(workers[2]!.terminated).toBe(true);
    expect(workers[0]!.terminated || workers[1]!.terminated).toBe(false);
    for (let i = 0; i < 2; i += 1) renderer.play(req());
    expect(workers).toHaveLength(4);
  });
});
