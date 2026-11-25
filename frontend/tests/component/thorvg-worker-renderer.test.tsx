import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThorvgWorkerRenderer } from '../../src/renderer/features/chat/adapters/reaction-anim/thorvg-worker-renderer';
import type { PlayRequest, RendererOptions } from '../../src/renderer/features/chat/adapters/reaction-anim/renderer';
import type { WorkerRequest } from '../../src/renderer/features/chat/adapters/reaction-anim/protocol';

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
  stops() { return this.posted.filter((p) => p.msg.type === 'stop').map((p) => p.msg.id); }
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
    expect(sent!.msg).toMatchObject({ type: 'play', width: 48, height: 48, dpr: 2, src: '/r/like/center.json', loop: false });
    const offscreen = (sent!.msg as Extract<WorkerRequest, { type: 'play' }>).canvas;
    expect(offscreen).toEqual({ offscreenOf: canvases[0] });
    expect(sent!.transfer).toEqual([offscreen]);

    workers[0]!.reply({ type: 'ended', id: sent!.msg.id, frames: 30, ms: 1000 });
    await expect(handle.done).resolves.toEqual({ outcome: 'ended', frames: 30, ms: 1000 });
    expect(r.host.querySelector('canvas')).toBeNull();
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
    await expect(effect.done).resolves.toMatchObject({ outcome: 'stopped' });
    await expect(activate.done).resolves.toMatchObject({ outcome: 'stopped' });
    expect(renderer.stats().big).toBe(1);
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

  it('stop() resolves stopped', async () => {
    const { renderer, workers } = setup();
    const r = req();
    const handle = renderer.play(r)!;
    handle.stop();
    handle.stop();
    await expect(handle.done).resolves.toEqual({ outcome: 'stopped', frames: 0, ms: 0 });
    expect(workers[0]!.stops()).toEqual([workers[0]!.plays()[0]!.id]);
    expect(r.host.querySelector('canvas')).toBeNull();
  });

  it('unmount releases the slot', async () => {
    const { renderer, workers } = setup();
    const handle = renderer.play(req())!;
    expect(renderer.stats().small).toBe(1);
    handle.stop();
    const id = workers[0]!.plays()[0]!.id;
    workers[0]!.reply({ type: 'ended', id, frames: 5, ms: 100 });
    workers[0]!.reply({ type: 'failed', id: 9999, reason: 'late' });
    await expect(handle.done).resolves.toMatchObject({ outcome: 'stopped' });
    expect(renderer.stats()).toEqual({ small: 0, big: 0, refused: 0, failed: 0 });
    // The freed slot is usable: 40 more small plays fit.
    expect(Array.from({ length: 40 }, () => renderer.play(req())).every((h) => h !== null)).toBe(true);
  });

  it('dispose stops every play and terminates the workers', async () => {
    const { renderer, workers } = setup();
    const a = renderer.play(req())!;
    renderer.play(req());
    renderer.dispose();
    await expect(a.done).resolves.toMatchObject({ outcome: 'stopped' });
    expect(workers.every((w) => w.terminated)).toBe(true);
    expect(renderer.play(req())).toBeNull();
  });
});
