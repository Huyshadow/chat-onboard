import { trustedWorkerUrl } from '@renderer/lib/trusted-worker';
import { FrameCache, frameKey, type FrameCacheStats } from '../frames/frame-cache';
import { pageTicker, type FrameTicker } from '../frames/frame-ticker';
import { createInPagePort, type WorkerPort } from '../workers/in-page-port';
import { PlayBook, type PlayContext, type Running } from '../core/play-book';
import { WorkerReply, type WorkerRequest } from '../core/protocol';
import type { PlayRequest, RendererOptions } from '../core/renderer';
import { SharedCanvases, type Ctx2d, type Surface } from '../frames/shared-canvas';
import animationWorkerUrl from '../workers/reaction-lottie.worker.ts?worker&url';

// cached-blit-shared (renderer benchmark): ThorVG in the worker rasterizes each (clip, pixel size, frame) ONCE into an
// ImageBitmap; the page keeps them in a FrameCache and ONE shared rAF ticker draws every live play from it into a shared
// canvas (one per picker bar, one per big group). A repeat of a clip costs the worker nothing. What it trades: memory for
// the cached frames (small LRU 16 MB, big group ~59 MB while it plays), and a first play that waits for its frames.

const MB = 1024 * 1024;
const SMALL_BYTES = 16 * MB;
const BIG_DROP_MS = 3000;
/** Frames asked of the worker at once; the next window is asked for this many frames before the current one runs out. */
const WINDOW = 30;
const PREFETCH = 10;

interface Live {
  r: PlayRequest;
  ctx: PlayContext;
  surface: Surface;
  clip: string;
  src: string;
  /** Pixel size the frames are rasterized at, and where they go on the surface (CSS px). */
  pxW: number;
  pxH: number;
  x: number;
  y: number;
  /** Whether x/y are known: a row play's host may still be hidden (display: none, an all-zero rect) when its play starts. */
  placed: boolean;
  group: string | undefined;
  startedAt: number | null;
  paused: boolean;
  pausedAt: number | null;
  /** The last tick this play ran on: a pause counts from it. */
  lastNow: number | null;
  shown: number;
  firstPlay: boolean;
}

interface Pending { clip: string; src: string; width: number; height: number; group: string | undefined; chunk: string; last: number }

const startAnimationWorker = (): WorkerPort => new Worker(trustedWorkerUrl(animationWorkerUrl), { type: 'module' });

export class CachedBlitRenderer extends PlayBook {
  readonly kind = 'cached-blit-shared';
  private readonly cache = new FrameCache<ImageBitmap>({ smallBytes: SMALL_BYTES, bigDropMs: BIG_DROP_MS });
  private readonly canvases: SharedCanvases;
  private readonly ticker: FrameTicker;
  private readonly makeWorker: () => WorkerPort;
  private readonly pool: (WorkerPort | null)[];
  private readonly lives = new Set<Live>();
  private readonly meta = new Map<string, { total: number; fps: number }>();
  private readonly requests = new Map<number, Pending>();
  private readonly asked = new Set<string>();
  private next = 0;
  private lastRequest = 0;
  private bigSeq = 0;
  private off: (() => void) | null = null;

  constructor(opts: RendererOptions & { makeWorker?: () => WorkerPort; ticker?: FrameTicker; context2d?: (c: HTMLCanvasElement) => Ctx2d | null }) {
    super(opts);
    const workers = opts.workers ?? 2;
    // REACTION_WORKERS=0: rasterize on the main thread (the sweep's 0 point).
    this.makeWorker = opts.makeWorker ?? (workers === 0 ? createInPagePort : startAnimationWorker);
    this.pool = new Array<WorkerPort | null>(Math.max(1, workers)).fill(null);
    this.ticker = opts.ticker ?? pageTicker();
    this.canvases = new SharedCanvases(this.dpr, opts.context2d);
  }

  /** Harness: the frame cache's bytes, hits, misses and evictions. */
  cacheStats(): FrameCacheStats {
    return this.cache.stats();
  }

  override dispose(): void {
    super.dispose();
    this.off?.();
    this.off = null;
    this.cache.dispose();
    for (const w of this.pool) w?.terminate();
    this.pool.fill(null);
  }

  protected start(r: PlayRequest, ctx: PlayContext): Running {
    const small = r.size === 'small';
    const owner = this.canvases.ownerOf(r.host, small);
    const row = owner !== r.host;
    const surface = this.canvases.acquire(owner, r.width, r.height, row);
    const dpr = this.dpr();
    const pxW = Math.round(r.width * dpr);
    const pxH = Math.round(r.height * dpr);
    const x = (surface.width - r.width) / 2;
    const y = (surface.height - r.height) / 2;
    const group = small ? undefined : (r.group ?? `big-${++this.bigSeq}`);
    if (group !== undefined) this.cache.setBigGroup(group);
    const clip = `${r.src}|${pxW}x${pxH}`;
    const live: Live = {
      // A row play is placed on its first draw with a laid-out host (place()); a host play is centred on its own canvas now.
      r, ctx, surface, clip, src: new URL(r.src, location.href).href, pxW, pxH, x, y, placed: !row, group,
      startedAt: null, paused: false, pausedAt: null, lastNow: null, shown: -1,
      firstPlay: !this.meta.has(clip) || !this.cache.has(frameKey(r.src, pxW, pxH, 0)),
    };
    this.lives.add(live);
    this.off ??= this.ticker.add((now) => this.tick(now));
    return {
      stop: () => this.drop(live),
      pause: () => { live.paused = true; },
      resume: () => { live.paused = false; },
      extra: () => ({ firstPlay: live.firstPlay }),
    };
  }

  private drop(live: Live) {
    if (!this.lives.delete(live)) return;
    this.canvases.release(live.surface);
    if (live.group !== undefined && ![...this.lives].some((l) => l.group === live.group)) this.cache.groupEnded(live.group);
  }

  private tick(now: number): boolean {
    for (const s of this.canvases.all()) {
      if (!s.owner.isConnected) {
        for (const l of [...this.lives]) if (l.surface === s) l.ctx.stopped();
        continue;
      }
      s.ctx.setTransform(1, 0, 0, 1, 0, 0);
      s.ctx.clearRect(0, 0, s.canvas.width, s.canvas.height);
    }
    for (const l of [...this.lives]) if (l.r.host.isConnected) this.draw(l, now);
      else l.ctx.stopped();
    if (this.lives.size > 0) return true;
    this.off = null;
    return false;
  }

  private draw(l: Live, now: number) {
    const meta = this.meta.get(l.clip);
    const first = meta ? this.cache.get(frameKey(l.r.src, l.pxW, l.pxH, 0)) : undefined;
    if (!meta || (l.startedAt === null && !first)) {
      this.ask(l, 0);
      return;
    }
    // Paused: hold the frame last shown (the canvas is cleared every tick, so it is drawn again); the clock skips the pause.
    if (l.paused) {
      l.pausedAt ??= l.lastNow ?? now;
      this.blit(l, l.shown);
      return;
    }
    if (l.pausedAt !== null) {
      if (l.startedAt !== null) l.startedAt += now - l.pausedAt;
      l.pausedAt = null;
    }
    l.startedAt ??= now;
    l.lastNow = now;
    let frame = Math.floor(((now - l.startedAt) * meta.fps) / 1000 + 1e-6);
    if (frame >= meta.total) {
      if (!l.r.loop) {
        l.ctx.ended();
        return;
      }
      frame %= meta.total;
    }
    if (frame % WINDOW >= WINDOW - PREFETCH) this.ask(l, (Math.floor(frame / WINDOW) + 1) * WINDOW, meta.total);
    if (!this.blit(l, frame)) {
      // Not rasterized yet: ask for its window and keep the last frame on screen meanwhile (no blank flash).
      this.ask(l, Math.floor(frame / WINDOW) * WINDOW);
      this.blit(l, l.shown);
      return;
    }
    if (frame !== l.shown) {
      l.shown = frame;
      l.ctx.frame(now);
    }
  }

  /** A row play's place on the row canvas, from the host's rect once it has one. Rects include the picker's pop-in scale;
   *  dividing by it gives layout pixels, which is what the canvas is sized in. */
  private place(l: Live): boolean {
    const h = l.r.host.getBoundingClientRect();
    if (h.width === 0 && h.height === 0) return false;
    const owner = l.surface.owner;
    const o = owner.getBoundingClientRect();
    const sx = owner.offsetWidth > 0 && o.width > 0 ? o.width / owner.offsetWidth : 1;
    const sy = owner.offsetHeight > 0 && o.height > 0 ? o.height / owner.offsetHeight : 1;
    l.x = (h.left - o.left) / sx + (h.width / sx - l.r.width) / 2;
    l.y = (h.top - o.top) / sy + (h.height / sy - l.r.height) / 2;
    l.placed = true;
    return true;
  }

  private blit(l: Live, frame: number): boolean {
    if (frame < 0) return false;
    if (!l.placed && !this.place(l)) return false;
    const bmp = this.cache.get(frameKey(l.r.src, l.pxW, l.pxH, frame));
    if (!bmp) return false;
    const dpr = this.dpr();
    l.surface.ctx.drawImage(bmp, l.x * dpr, l.y * dpr, l.pxW, l.pxH);
    return true;
  }

  /** Ask the worker for one window of frames, once until it is answered. */
  private ask(l: Live, from: number, total = Infinity) {
    if (from >= total) return;
    const chunk = `${l.clip}|${from}`;
    if (this.asked.has(chunk)) return;
    const worker = this.pickWorker();
    if (!worker) {
      l.ctx.failed('worker-start');
      return;
    }
    this.asked.add(chunk);
    const id = ++this.lastRequest;
    this.requests.set(id, { clip: l.clip, src: l.r.src, width: l.pxW, height: l.pxH, group: l.group, chunk, last: from + WINDOW - 1 });
    worker.postMessage({ type: 'frames', id, src: l.src, width: l.pxW, height: l.pxH, from, count: WINDOW } satisfies WorkerRequest);
  }

  private received(data: unknown) {
    const parsed = WorkerReply.safeParse(data);
    if (!parsed.success) return;
    const reply = parsed.data;
    if (reply.type === 'frame') {
      const req = this.requests.get(reply.id);
      // A frame nobody waits for (renderer disposed) is closed at once; one of a replaced big group is closed by the cache.
      if (!req || this.disposed) {
        reply.bitmap.close();
        return;
      }
      this.meta.set(req.clip, { total: reply.total, fps: reply.fps });
      this.cache.put(frameKey(req.src, req.width, req.height, reply.index), reply.bitmap, req.group);
      if (reply.index >= Math.min(req.last, reply.total - 1)) this.settleRequest(reply.id, req);
    } else if (reply.type === 'failed') {
      const req = this.requests.get(reply.id);
      if (!req) return;
      this.settleRequest(reply.id, req);
      for (const l of [...this.lives]) if (l.clip === req.clip) l.ctx.failed(reply.reason);
    }
  }

  private settleRequest(id: number, req: Pending) {
    this.requests.delete(id);
    // A big group's window is asked again if the group plays again after its frames were dropped.
    this.asked.delete(req.chunk);
  }

  private pickWorker(): WorkerPort | null {
    const slot = this.next++ % this.pool.length;
    let worker = this.pool[slot];
    if (!worker) {
      try {
        worker = this.makeWorker();
      } catch {
        return null;
      }
      const started = worker;
      started.onmessage = (e) => this.received(e.data);
      const failAll = () => {
        started.terminate();
        if (this.pool[slot] === started) this.pool[slot] = null;
        for (const [id, req] of [...this.requests]) this.settleRequest(id, req);
      };
      started.onerror = failAll;
      started.onmessageerror = failAll;
      this.pool[slot] = started;
    }
    return worker;
  }
}
