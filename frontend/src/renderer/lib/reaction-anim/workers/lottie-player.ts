import type { WorkerReply, WorkerRequest } from '../core/protocol';

// The animation worker's logic, kept free of the worker global and of dotlottie-web itself so a node test can
// drive it with a fake player, fake fetch and fake timers. `reaction-lottie.worker.ts` wires the real ones.

/** The slice of dotlottie-web's `DotLottie` the worker uses. */
export interface LottieAnimation {
  readonly isLoaded: boolean;
  /** Frames in the file; the last one is `totalFrames - 1`. */
  readonly totalFrames: number;
  /** Seconds, first frame to last at speed 1. */
  readonly duration: number;
  /** Seeks and draws; fractional frames are interpolated. */
  setFrame(frame: number): void;
  addEventListener(type: 'load' | 'loadError' | 'renderError', listener: (event: { type: string; error?: unknown }) => void): void;
  destroy(): void;
}

export interface LottieConfig {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  data: string;
  autoplay: false;
  loop: false;
  renderConfig: { autoResize: false; freezeOnOffscreen: false; devicePixelRatio: number };
}

export interface LottiePlayerDeps {
  create(config: LottieConfig): LottieAnimation;
  fetch(src: string): Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
  /** Web: a downloaded part's JSON by sha256, read from Cache Storage; a play whose `src` is `r/<sha256>` loads through it, not `fetch`. */
  readPart?(sha256: string): Promise<string>;
  post(reply: WorkerReply, transfer?: Transferable[]): void;
  now(): number;
  /** The canvas a loaded animation draws on, which plays copy from (worker: OffscreenCanvas). */
  offscreen?(width: number, height: number): OffscreenCanvas;
  /** How many loaded animations the player keeps (default MAX_LOADED). */
  maxLoaded?: number;
  /** Harness only (thorvg-main): send when each frame was drawn in `ended.frame_times`. */
  recordFrames?: boolean;
  /** The worker's requestAnimationFrame: plays with `clock: 'raf'` draw on display frames instead of a timer. */
  raf?(callback: () => void): number;
  cancelRaf?(handle: number): void;
}

/**
 * Loaded animations kept per player: a clip at one size is one. The picker's six hover clips, a tap's two, a long press's two
 * at both sizes stay loaded; a clip falls out when the least recently used of more than this many.
 */
export const MAX_LOADED = 24;

/** The files are 60 fps; draw every frame (the product floor is 50 fps, so halving is not an option). */
const FPS = 60;
const FRAME_MS = 1000 / FPS;
/** How early a display frame may come and still draw the next 60 fps frame: vsync jitters by a millisecond or two around 16.7 ms. */
const RAF_EARLY_MS = 4;

/**
 * One clip loaded at one pixel size, on its own canvas. Loading costs far more than a frame (ThorVG, 7 Dec: 4-11 ms for a hover
 * clip and 25-39 ms for an effect against 0.15-0.3 ms a frame, before CPU throttling), and a worker loading a clip draws
 * nothing else meanwhile: the picker's bar, opened again and again, loaded its six clips every time. So each clip is loaded
 * once and every play of it seeks it and copies the frame onto its own canvas.
 */
interface Loaded {
  anim: LottieAnimation;
  canvas: OffscreenCanvas;
  /** Plays drawing from it now: it is never dropped from the cache while one is. */
  users: number;
}

type CopyTarget = Pick<OffscreenCanvasRenderingContext2D, 'clearRect' | 'drawImage'>;

interface Play {
  id: number;
  loop: boolean;
  anim: LottieAnimation | null;
  /** The loaded clip this play copies from, and its own canvas's context. */
  loaded: Loaded | null;
  ctx: CopyTarget | null;
  width: number;
  height: number;
  /** Cancels the pending tick (timer or frame request). */
  cancel: (() => void) | undefined;
  /** Ticks on the worker's display frames (REACTION_WORKER_CLOCK=raf) rather than a timer. */
  raf: boolean;
  frames: number;
  /** When the first frame was drawn: `ms` in `ended` counts from here. */
  firstAt: number | null;
  /** When the current loop pass started. */
  cycleAt: number;
  /** Harness measures: time spent inside `setFrame`, the time of the last tick and the longest gap between two ticks (ms). */
  drawMs: number;
  lastTickAt: number | null;
  maxGapMs: number;
  /** When pause() came in; null while running. */
  pausedAt: number | null;
  frameTimes: number[] | null;
}

/** A downloaded react part named by its `localPath` (`r/<sha256>`, react-part-path.ts). */
const PART_SRC = /^r\/([0-9a-f]{64})$/;

export function createLottiePlayer(deps: LottiePlayerDeps) {
  // One fetch per file for the worker's lifetime; a failed fetch is dropped so the next play can retry.
  const files = new Map<string, Promise<string>>();
  const plays = new Map<number, Play>();

  // `inline`: the clip's JSON the page already has (desktop: a downloaded react part; the CSP keeps the worker from fetching `media:`):
  // `src` is then only its name. Web: a downloaded part comes as `r/<sha256>` with no text, and `readPart` reads it here.
  const load = (src: string, inline?: string): Promise<string> => {
    let file = files.get(src);
    if (!file) {
      const part = inline === undefined && deps.readPart ? PART_SRC.exec(src)?.[1] : undefined;
      file = inline !== undefined
        ? Promise.resolve(inline)
        : part !== undefined
          ? deps.readPart!(part)
          : deps.fetch(src).then((res) => {
            if (!res.ok) throw new Error(`fetch ${res.status}`);
            return res.text();
          });
      files.set(src, file);
      file.catch(() => files.delete(src));
    }
    return file;
  };

  // Loaded clips by src and pixel size, least recently used first (a Map keeps insertion order).
  const cache = new Map<string, Promise<Loaded>>();
  const settled = new Map<string, Loaded>();
  const destroy = (anim: LottieAnimation) => {
    try {
      anim.destroy();
    } catch {
      // Destroying a broken player must not hide the reply the page waits for.
    }
  };
  const forget = (key: string) => {
    const l = settled.get(key);
    cache.delete(key);
    settled.delete(key);
    if (l) destroy(l.anim);
  };
  // The power ladder lowers it (a `limit` message); a clip in use is never forgotten, so the cache may sit above it until plays end.
  let maxLoaded = deps.maxLoaded ?? MAX_LOADED;
  // The newest clip is never forgotten: it has just loaded for a play that has not taken it yet (users counts from the next microtask).
  const trim = () => {
    const newest = [...cache.keys()].at(-1);
    for (const key of cache.keys()) {
      if (cache.size <= maxLoaded) return;
      const l = settled.get(key);
      if (l && l.users === 0 && key !== newest) forget(key);
    }
  };
  const loadAt = (src: string, width: number, height: number, dpr: number, inline?: string): Promise<Loaded> => {
    const key = `${src}|${width}x${height}`;
    let l = cache.get(key);
    if (l) {
      // Most recently used goes last.
      cache.delete(key);
      cache.set(key, l);
      return l;
    }
    l = load(src, inline).then((data) => new Promise<Loaded>((resolve, reject) => {
      const canvas = (deps.offscreen ?? ((w, h) => new OffscreenCanvas(w, h)))(width, height);
      const anim = deps.create({ canvas, data, autoplay: false, loop: false, renderConfig: { autoResize: false, freezeOnOffscreen: false, devicePixelRatio: dpr } });
      const made: Loaded = { anim, canvas, users: 0 };
      anim.addEventListener('loadError', (e) => { destroy(anim); reject(e.error ?? new Error('load error')); });
      anim.addEventListener('renderError', () => { if (settled.get(key) === made) forget(key); });
      const ready = () => {
        if (cache.get(key) !== l) return;
        settled.set(key, made);
        resolve(made);
        trim();
      };
      if (anim.isLoaded) ready();
      else anim.addEventListener('load', ready);
    }));
    cache.set(key, l);
    l.catch(() => { if (cache.get(key) === l) cache.delete(key); });
    trim();
    return l;
  };

  // The worker blanks its own canvas: the clip disappears on the worker's next frame, even while the page is busy and its
  // `ended` handler has not run yet.
  const drop = (p: Play) => {
    plays.delete(p.id);
    p.cancel?.();
    p.ctx?.clearRect(0, 0, p.width, p.height);
    if (p.loaded) p.loaded.users -= 1;
    p.loaded = null;
    trim();
  };

  const end = (p: Play) => {
    if (plays.get(p.id) !== p) return;
    drop(p);
    // draw_ms and max_frame_ms only when something was drawn (a stop before the file loaded answers zeros, as it always did).
    deps.post({
      type: 'ended', id: p.id, frames: p.frames, ms: p.firstAt === null ? 0 : deps.now() - p.firstAt,
      ...(p.frames > 0 && { draw_ms: Math.round(p.drawMs * 10) / 10, max_frame_ms: Math.round(p.maxGapMs * 10) / 10 }),
      ...(p.frameTimes && { frame_times: p.frameTimes }),
    });
  };

  const fail = (p: Play, error: unknown) => {
    if (plays.get(p.id) !== p) return;
    // A clip that threw while drawing is not drawn again: every play of it fails, and the next one loads it afresh.
    const broken = p.loaded;
    drop(p);
    if (broken) {
      for (const [key, l] of settled) if (l === broken) forget(key);
      for (const other of [...plays.values()]) if (other.loaded === broken) fail(other, error);
    }
    deps.post({ type: 'failed', id: p.id, reason: error instanceof Error ? error.message : String(error) });
  };

  // The next tick: a timer aimed at `at`, or the next display frame (whose tick skips itself until `at` is near).
  const schedule = (p: Play, at: number) => {
    if (p.raf && deps.raf && deps.cancelRaf) {
      const cancelRaf = deps.cancelRaf;
      const handle = deps.raf(() => tick(p));
      p.cancel = () => cancelRaf(handle);
    } else {
      const timer = setTimeout(() => tick(p), Math.max(0, at - deps.now()));
      p.cancel = () => clearTimeout(timer);
    }
  };

  // Self-driven loop: the frame shown follows elapsed time at the file's own rate, drawn at most 60 times a second.
  const tick = (p: Play) => {
    p.cancel = undefined;
    if (plays.get(p.id) !== p || !p.anim || p.pausedAt !== null) return;
    try {
      const t = deps.now();
      // A display faster than 60 Hz (raf clock): a frame that comes well before the next 60 fps slot draws nothing.
      if (p.firstAt !== null && t < p.firstAt + p.frames * FRAME_MS - RAF_EARLY_MS) return schedule(p, t);
      p.firstAt ??= t;
      const last = Math.max(0, p.anim.totalFrames - 1);
      const rate = p.anim.duration > 0 ? p.anim.totalFrames / p.anim.duration : 60;
      const frame = Math.max(0, ((t - p.cycleAt) / 1000) * rate);
      const atEnd = frame >= last;
      if (p.lastTickAt !== null) p.maxGapMs = Math.max(p.maxGapMs, t - p.lastTickAt);
      p.lastTickAt = t;
      p.anim.setFrame(atEnd ? last : frame);
      if (p.ctx && p.loaded) {
        p.ctx.clearRect(0, 0, p.width, p.height);
        p.ctx.drawImage(p.loaded.canvas, 0, 0);
      }
      p.drawMs += deps.now() - t;
      p.frames++;
      if (p.frames === 1) deps.post({ type: 'drawn', id: p.id });
      p.frameTimes?.push(t);
      const next = p.firstAt + p.frames * FRAME_MS;
      if (atEnd) {
        if (!p.loop) return end(p);
        // The next drawn frame is frame 0 of the next pass.
        p.cycleAt = next;
      }
      schedule(p, next);
    } catch (error) {
      fail(p, error);
    }
  };

  const play = async (msg: Extract<WorkerRequest, { type: 'play' }>) => {
    const old = plays.get(msg.id);
    if (old) drop(old);
    const p: Play = { id: msg.id, loop: msg.loop, anim: null, loaded: null, ctx: null, width: msg.width, height: msg.height, cancel: undefined, raf: msg.clock === 'raf', frames: 0,
      firstAt: null, cycleAt: 0, drawMs: 0, lastTickAt: null, maxGapMs: 0, pausedAt: null, frameTimes: deps.recordFrames ? [] : null };
    plays.set(msg.id, p);
    try {
      msg.canvas.width = msg.width;
      msg.canvas.height = msg.height;
      const ctx = msg.canvas.getContext('2d') as CopyTarget | null;
      if (!ctx) throw new Error('no 2d context');
      p.ctx = ctx;
      const loaded = await loadAt(msg.src, msg.width, msg.height, msg.dpr, msg.data);
      if (plays.get(p.id) !== p) return;
      loaded.users += 1;
      p.loaded = loaded;
      p.anim = loaded.anim;
      if (p.pausedAt !== null) return;
      p.cycleAt = deps.now();
      tick(p);
    } catch (error) {
      fail(p, error);
    }
  };

  // cached-blit-shared: frames of a loaded clip (the same cache as plays), drawn one by one and handed back as transferred
  // ImageBitmaps. The page caches them; the worker keeps none.
  const frames = async (msg: Extract<WorkerRequest, { type: 'frames' }>) => {
    try {
      const { anim, canvas } = await loadAt(msg.src, msg.width, msg.height, 1);
      const total = anim.totalFrames;
      const fps = anim.duration > 0 ? total / anim.duration : FPS;
      for (let i = msg.from; i < Math.min(total, msg.from + msg.count); i++) {
        anim.setFrame(i);
        const bitmap = canvas.transferToImageBitmap();
        deps.post({ type: 'frame', id: msg.id, index: i, total, fps, bitmap }, [bitmap]);
      }
    } catch (error) {
      deps.post({ type: 'failed', id: msg.id, reason: error instanceof Error ? error.message : String(error) });
    }
  };

  // A paused play keeps its slot and its last frame on screen; resume shifts its clock by the paused time, so the clip
  // continues where it stopped and the gap is not counted as a slow frame.
  const pause = (p: Play) => {
    if (p.pausedAt !== null) return;
    p.pausedAt = deps.now();
    p.cancel?.();
    p.cancel = undefined;
  };
  const resume = (p: Play) => {
    if (p.pausedAt === null) return;
    const paused = deps.now() - p.pausedAt;
    p.pausedAt = null;
    if (p.firstAt === null) {
      // Paused before the first frame: start now if the file is loaded, else `load` starts it as usual.
      if (p.anim?.isLoaded) {
        p.cycleAt = deps.now();
        tick(p);
      }
      return;
    }
    p.firstAt += paused;
    p.cycleAt += paused;
    if (p.lastTickAt !== null) p.lastTickAt += paused;
    tick(p);
  };

  return {
    handle(data: unknown): void {
      const msg = data as WorkerRequest | null;
      if (msg?.type === 'play' && typeof msg.id === 'number') void play(msg);
      else if (msg?.type === 'frames' && typeof msg.id === 'number') void frames(msg);
      else if (msg?.type === 'stop' && typeof msg.id === 'number') {
        const p = plays.get(msg.id);
        // Always answer a stop: the page waits for this `ended` to read the play's frames/ms.
        if (p) end(p);
        else deps.post({ type: 'ended', id: msg.id, frames: 0, ms: 0 });
      } else if ((msg?.type === 'pause' || msg?.type === 'resume') && typeof msg.id === 'number') {
        const p = plays.get(msg.id);
        if (p) (msg.type === 'pause' ? pause : resume)(p);
      } else if (msg?.type === 'limit' && Number.isInteger(msg.maxLoaded) && msg.maxLoaded > 0) {
        maxLoaded = msg.maxLoaded;
        trim();
      }
    },
  };
}
