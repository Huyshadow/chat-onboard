import { trustedWorkerUrl } from '@renderer/lib/trusted-worker';
import { benchWorkerOptions } from '../bench/bench-api';
import type { WorkerClock } from '@shared/reaction-config';
import { MAX_REACT_STILL_BYTES } from '@shared/limits';
import { reactPartSha } from '@shared/react-part-path';
import type { WorkerPort } from '../workers/in-page-port';
import { WorkerReply, type WorkerRequest } from '../core/protocol';
import { SMALL_CAP, type PlayHandle, type PlayRequest, type PlayResult, type ReactionRenderer, type RenderLimits, type RendererOptions, type RendererStats } from '../core/renderer';
// `?worker&url`, as in search-client.ts: the only syntax Vite bundles a worker for that still lets the URL go
// through the Trusted Types policy before `new Worker()`.
import animationWorkerUrl from '../workers/reaction-lottie.worker.ts?worker&url';

// A ?bench page names it, so its wasm probe answers the perf bench (bench-api.ts); otherwise a plain module worker.
const startAnimationWorker = () => new Worker(trustedWorkerUrl(animationWorkerUrl), benchWorkerOptions());

export async function renderLottieStill(file: File, signal: AbortSignal): Promise<File> {
  const data = await file.text();
  signal.throwIfAborted();
  const worker = startAnimationWorker();
  const png = await new Promise<Blob>((resolve, reject) => {
    const finish = (result: Blob | Error) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      worker.terminate();
      if (result instanceof Blob) resolve(result);
      else reject(result);
    };
    const fail = () => finish(new Error('Lottie still rendering failed'));
    const abort = () => finish(new DOMException('Rendering canceled', 'AbortError'));
    const timer = setTimeout(fail, 10_000);
    worker.onerror = fail;
    worker.onmessageerror = fail;
    worker.onmessage = ({ data }: MessageEvent<unknown>) => {
      const reply = WorkerReply.safeParse(data);
      if (reply.success && reply.data.type === 'still') finish(reply.data.png);
      else fail();
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      worker.postMessage({ type: 'still', id: 1, data } satisfies WorkerRequest);
    } catch {
      fail();
    }
  });
  if (png.type !== 'image/png' || png.size === 0 || png.size > MAX_REACT_STILL_BYTES) {
    throw new Error('Invalid Lottie still PNG');
  }
  return new File([png], file.name.replace(/\.json$/i, '') + '.png', { type: 'image/png' });
}

/** Adaptive pool (maxWorkers above poolSize): a worker is added when every running one carries this many plays' worth of load. */
export const WORKER_GROW_AT = 8;
/** A big play (long press, 160 px) weighs this many small ones. */
const BIG_WEIGHT = 4;
/** An added worker with nothing to draw for this long is stopped; the first poolSize workers stay. */
export const WORKER_IDLE_MS = 10_000;
const IDLE_CHECK_MS = 2_000;
// How long a stopped play waits for the worker's `ended` (its real frames/ms) before reporting zeros.
const STOP_REPLY_MS = 1000;

interface Play {
  id: number;
  worker: WorkerPort;
  size: PlayRequest['size'];
  group: string | undefined;
  /** Frees the cap slot and removes the canvas. */
  release(): void;
  resolve(result: PlayResult): void;
  /** The worker drew the first frame. */
  drawn(): void;
}

/** A play that was stopped: its slot is free, `done` waits for the worker's last frame count. */
interface Stopping {
  worker: WorkerPort;
  finish(frames: number, ms: number, measures?: Measures): void;
}

/** What the worker measured of a play (harness only), as the result names it; nothing when it sent none. */
type Measures = Pick<PlayResult, 'drawMs' | 'maxFrameMs' | 'frameTimes'>;
const measuresOf = (reply: { draw_ms?: number | undefined; max_frame_ms?: number | undefined; frame_times?: number[] | undefined }): Measures => ({
  ...(reply.draw_ms !== undefined && { drawMs: reply.draw_ms }),
  ...(reply.max_frame_ms !== undefined && { maxFrameMs: reply.max_frame_ms }),
  ...(reply.frame_times !== undefined && { frameTimes: reply.frame_times }),
});

/**
 * Default renderer: dotlottie-web (ThorVG) in a small pool of module workers, started lazily and used round-robin
 * per play. With `maxWorkers` above the pool size the pool is adaptive: a play goes to the least busy worker, a wave of
 * plays (a pull that applied many taps on screen) adds workers up to `maxWorkers`, and an added worker idle for
 * WORKER_IDLE_MS is stopped again. A play never moves between workers. Each play mounts a fresh <canvas> in the host and transfers it to the worker, which draws there.
 * As `thorvg-main` (renderer benchmark) the same class drives the same player on the main thread through an in-page
 * port, and the canvas is not transferred. As `lottie-worker` / `raw-worker` (renderer benchmark) it drives the same
 * player with another engine in another worker file (engine-workers.ts): only the engine differs; `raw-main` is the raw
 * engine on the main thread through the in-page port, as thorvg-main is for ThorVG.
 */
export type WorkerRendererKind = 'thorvg-worker' | 'thorvg-main' | 'lottie-worker' | 'raw-worker' | 'raw-main';

export class ThorvgWorkerRenderer implements ReactionRenderer {
  readonly kind: WorkerRendererKind;
  // Every player it runs (worker or in-page) is given `readPart` (part-reader.ts).
  readonly readsParts = true;
  private readonly makeWorker: () => WorkerPort;
  private readonly reducedMotion: () => boolean;
  private readonly dpr: () => number;
  private readonly log: (event: string, f?: object) => void;
  private readonly clock: WorkerClock;
  private readonly pool: (WorkerPort | null)[];
  /** The fixed part of the pool; slots above it are added under load and stopped when idle. */
  private readonly minPool: number;
  private readonly maxPool: number;
  private readonly idleSince = new Map<WorkerPort, number>();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private peakWorkers = 0;
  private readonly plays = new Map<number, Play>();
  private readonly stopping = new Map<number, Stopping>();
  private readonly logged = new Set<string>();
  private next = 0;
  private lastId = 0;
  private refused = 0;
  private failed = 0;
  private disposed = false;
  // The power ladder's limits (limit()); until it sets them, SMALL_CAP, the worker's own MAX_LOADED and a pool that may grow.
  private smallCap = SMALL_CAP;
  private maxLoaded: number | null = null;
  private addWorkers = true;

  constructor(opts: RendererOptions & { makeWorker?: () => WorkerPort; poolSize?: number; kind?: WorkerRendererKind } = {}) {
    this.kind = opts.kind ?? 'thorvg-worker';
    this.makeWorker = opts.makeWorker ?? startAnimationWorker;
    this.reducedMotion = opts.reducedMotion ?? (() => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
    this.dpr = opts.dpr ?? (() => globalThis.devicePixelRatio || 1);
    this.log = opts.log ?? ((event, f) => console.warn(event, f));
    this.clock = opts.workerClock ?? 'raf';
    this.minPool = Math.max(1, opts.poolSize ?? 2);
    this.maxPool = Math.max(this.minPool, opts.maxWorkers ?? this.minPool);
    this.pool = new Array<WorkerPort | null>(this.minPool).fill(null);
  }

  play(r: PlayRequest): PlayHandle | null {
    if (this.disposed || this.reducedMotion()) return null;
    if (r.size === 'small' && this.count('small') >= this.smallCap) {
      this.refused++;
      return null;
    }
    // One big group at a time: a new long press replaces the running one; its own effect + activate run together.
    if (r.size === 'big') {
      for (const p of [...this.plays.values()]) {
        if (p.size === 'big' && (r.group === undefined || p.group !== r.group)) this.stopPlay(p);
      }
    }

    const worker = this.pickWorker();
    if (!worker) return this.fail('worker-start');

    const dpr = this.dpr();
    const width = Math.round(r.width * dpr);
    const height = Math.round(r.height * dpr);
    const canvas = document.createElement('canvas');
    canvas.style.width = `${r.width}px`;
    canvas.style.height = `${r.height}px`;
    canvas.width = width;
    canvas.height = height;
    r.host.append(canvas);
    const id = ++this.lastId;
    try {
      // The worker resolves URLs against its own script URL (under /assets/), so it gets the page-resolved one. A downloaded part
      // keeps its `r/<sha256>` name: the worker reads that from Cache Storage (`readPart`), and a page URL of it would be fetched (404).
      const src = reactPartSha(r.src) !== null && r.src.startsWith('r/') ? r.src : new URL(r.src, location.href).href;
      // A *-main kind runs its player in the page (in-page-port.ts): the canvas is handed over as is, not transferred.
      if (this.kind.endsWith('-main')) {
        worker.postMessage({ type: 'play', id, canvas, src, width, height, dpr, loop: r.loop, clock: this.clock, ...(r.data !== undefined && { data: r.data }) } satisfies WorkerRequest);
      } else {
        const offscreen = canvas.transferControlToOffscreen();
        worker.postMessage({ type: 'play', id, canvas: offscreen, src, width, height, dpr, loop: r.loop, clock: this.clock, ...(r.data !== undefined && { data: r.data }) } satisfies WorkerRequest, [offscreen]);
      }
    } catch {
      // A canvas that was already transferred, or a worker that cannot take it: no animation, the static image stays.
      canvas.remove();
      return this.fail('transfer');
    }

    let resolve!: (result: PlayResult) => void;
    const done = new Promise<PlayResult>((res) => { resolve = res; });
    let drawn!: () => void;
    const firstFrame = new Promise<void>((res) => { drawn = res; });
    const play: Play = {
      id, worker, size: r.size, group: r.group,
      release: () => {
        this.plays.delete(id);
        canvas.remove();
      },
      resolve: (result) => resolve(result),
      drawn: () => drawn(),
    };
    this.plays.set(id, play);
    const send = (type: 'pause' | 'resume') => {
      if (this.plays.get(id) === play) worker.postMessage({ type, id } satisfies WorkerRequest);
    };
    return { stop: () => this.stopPlay(play), done, drawn: firstFrame, pause: () => send('pause'), resume: () => send('resume') };
  }

  /** Starts the fixed pool now (the slots a play would start lazily); the added slots still start only under load. */
  warm(): void {
    if (this.disposed) return;
    for (let slot = 0; slot < this.minPool; slot++) this.startAt(slot);
  }

  // Plays already running keep going. A lower maxLoaded reaches every running worker now (and each one started later); with
  // addWorkers off, the added workers with nothing to draw are stopped now and the busy ones when the idle check finds them idle.
  limit(limits: RenderLimits): void {
    this.smallCap = limits.smallCap;
    this.addWorkers = limits.addWorkers;
    if (this.maxLoaded !== limits.maxLoaded) {
      this.maxLoaded = limits.maxLoaded;
      for (const w of this.pool) w?.postMessage({ type: 'limit', maxLoaded: limits.maxLoaded } satisfies WorkerRequest);
    }
    if (!limits.addWorkers) {
      for (let i = this.minPool; i < this.pool.length; i += 1) {
        const w = this.pool[i];
        if (w && !this.busyWorker(w)) this.stopAdded(i, w);
      }
    }
  }

  stats(): RendererStats {
    return {
      small: this.count('small'), big: this.count('big'), refused: this.refused, failed: this.failed, workers: this.pool.filter(Boolean).length,
      peakWorkers: this.peakWorkers, busy: this.busy(),
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const p of [...this.plays.values()]) this.settle(p, { outcome: 'stopped', frames: 0, ms: 0 });
    for (const s of [...this.stopping.values()]) s.finish(0, 0);
    for (const w of this.pool) w?.terminate();
    this.pool.fill(null);
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = null;
  }

  private count(size: PlayRequest['size']): number {
    let n = 0;
    for (const p of this.plays.values()) if (p.size === size) n++;
    return n;
  }

  private settle(p: Play, result: PlayResult) {
    if (this.plays.get(p.id) !== p) return;
    p.release();
    p.resolve(result);
  }

  // The slot is freed at once (unmount, replaced big group). `done` waits for the worker's `ended` answer to the
  // stop, whose frames/ms are the play's real rate (the perf check reads them); zeros if it does not come in time.
  private stopPlay(p: Play) {
    if (this.plays.get(p.id) !== p) return;
    p.release();
    p.worker.postMessage({ type: 'stop', id: p.id } satisfies WorkerRequest);
    const finish = (frames: number, ms: number, measures: Measures = {}) => {
      clearTimeout(timer);
      this.stopping.delete(p.id);
      p.resolve({ outcome: 'stopped', frames, ms, ...measures });
    };
    const timer = setTimeout(() => finish(0, 0), STOP_REPLY_MS);
    this.stopping.set(p.id, { worker: p.worker, finish });
  }

  private pickWorker(): WorkerPort | null {
    if (this.maxPool > this.minPool) return this.startAt(this.leastBusySlot());
    const slot = this.next % this.pool.length;
    this.next++;
    return this.startAt(slot);
  }

  /** Every running play's weight over what the largest pool carries before it would grow (maxPool × WORKER_GROW_AT), 0..1. */
  private busy(): number {
    let n = 0;
    for (const p of this.plays.values()) n += p.size === 'big' ? BIG_WEIGHT : 1;
    return Math.min(1, n / (this.maxPool * WORKER_GROW_AT));
  }

  /** The play's weight on a worker: what it runs now. */
  private loadOf(worker: WorkerPort): number {
    let n = 0;
    for (const p of this.plays.values()) if (p.worker === worker) n += p.size === 'big' ? BIG_WEIGHT : 1;
    return n;
  }

  // A fixed slot not started yet counts as idle (it starts lazily, as in round-robin); an added slot that was stopped is
  // skipped. When even the least busy worker is full, a slot is added, up to maxWorkers.
  private leastBusySlot(): number {
    let best = -1;
    let bestLoad = Infinity;
    for (let i = 0; i < this.pool.length; i += 1) {
      const w = this.pool[i];
      if (!w && i >= this.minPool) continue;
      const load = w ? this.loadOf(w) : 0;
      if (load < bestLoad) { best = i; bestLoad = load; }
    }
    if (bestLoad < WORKER_GROW_AT || !this.addWorkers) return best;
    const free = this.pool.findIndex((w, i) => i >= this.minPool && !w);
    if (free >= 0) return free;
    if (this.pool.length < this.maxPool) { this.pool.push(null); return this.pool.length - 1; }
    return best;
  }

  private startAt(slot: number): WorkerPort | null {
    let worker = this.pool[slot];
    if (!worker) {
      try {
        worker = this.makeWorker();
      } catch {
        // A refused Trusted Types policy or worker URL throws here; the play falls back instead of throwing into a tap.
        return null;
      }
      const started = worker;
      started.onmessage = (event: MessageEvent<unknown>) => {
        const parsed = WorkerReply.safeParse(event.data);
        if (!parsed.success) return;
        const reply = parsed.data;
        // still: renderLottieStill's own worker; frame: cached-blit-shared's protocol, never asked by this renderer.
        if (reply.type === 'still' || reply.type === 'frame') return;
        if (reply.type === 'drawn') {
          const drawnPlay = this.plays.get(reply.id);
          if (drawnPlay?.worker === started) drawnPlay.drawn();
          return;
        }
        const stopping = this.stopping.get(reply.id);
        if (stopping?.worker === started) {
          if (reply.type === 'ended') stopping.finish(reply.frames, reply.ms, measuresOf(reply));
          else stopping.finish(0, 0);
          return;
        }
        const play = this.plays.get(reply.id);
        if (!play || play.worker !== started) return;
        if (reply.type === 'ended') this.settle(play, { outcome: 'ended', frames: reply.frames, ms: reply.ms, ...measuresOf(reply) });
        else this.failPlay(play, reply.reason);
      };
      // A dead worker never answers: fail its plays and let the next play on this slot start a fresh one.
      const failAll = () => {
        started.terminate();
        if (this.pool[slot] === started) this.pool[slot] = null;
        for (const p of [...this.plays.values()]) if (p.worker === started) this.failPlay(p, 'worker-error');
        for (const s of [...this.stopping.values()]) if (s.worker === started) s.finish(0, 0);
      };
      started.onerror = failAll;
      started.onmessageerror = failAll;
      this.pool[slot] = started;
      if (this.maxLoaded !== null) started.postMessage({ type: 'limit', maxLoaded: this.maxLoaded } satisfies WorkerRequest);
      this.peakWorkers = Math.max(this.peakWorkers, this.pool.filter(Boolean).length);
      if (slot >= this.minPool) this.watchIdle();
    }
    return worker;
  }

  // While an added worker lives: every IDLE_CHECK_MS, one with no play and no stop answer pending for WORKER_IDLE_MS is stopped.
  private watchIdle() {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      const now = Date.now();
      let alive = 0;
      for (let i = this.minPool; i < this.pool.length; i += 1) {
        const w = this.pool[i];
        if (!w) continue;
        const busy = this.busyWorker(w);
        if (busy || !this.idleSince.has(w)) this.idleSince.set(w, now);
        if (!busy && (!this.addWorkers || now - this.idleSince.get(w)! >= WORKER_IDLE_MS)) {
          this.stopAdded(i, w);
        } else {
          alive += 1;
        }
      }
      if (alive === 0 && this.idleTimer) {
        clearInterval(this.idleTimer);
        this.idleTimer = null;
      }
    }, IDLE_CHECK_MS);
  }

  private busyWorker(w: WorkerPort): boolean {
    return [...this.plays.values()].some((p) => p.worker === w) || [...this.stopping.values()].some((s) => s.worker === w);
  }

  private stopAdded(slot: number, w: WorkerPort) {
    w.terminate();
    this.idleSince.delete(w);
    this.pool[slot] = null;
  }

  private failPlay(p: Play, reason: string) {
    this.fail(reason);
    this.settle(p, { outcome: 'failed', frames: 0, ms: 0 });
  }

  // Counted every time, logged once per reason: a missing file would otherwise log on every hover.
  private fail(reason: string): null {
    this.failed++;
    if (!this.logged.has(reason)) {
      this.logged.add(reason);
      this.log('reaction-anim-failed', { reason });
    }
    return null;
  }
}
