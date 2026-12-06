import type { WorkerReply, WorkerRequest } from './protocol';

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
  post(reply: WorkerReply, transfer?: Transferable[]): void;
  now(): number;
  /** cached-blit-shared: a canvas to rasterize `frames` requests on (worker: OffscreenCanvas). */
  offscreen?(width: number, height: number): OffscreenCanvas;
  /** Harness only (thorvg-main): send when each frame was drawn in `ended.frame_times`. */
  recordFrames?: boolean;
}

/** The files are 60 fps; draw every frame (the product floor is 50 fps, so halving is not an option). */
const FPS = 60;
const FRAME_MS = 1000 / FPS;

interface Play {
  id: number;
  loop: boolean;
  anim: LottieAnimation | null;
  timer: ReturnType<typeof setTimeout> | undefined;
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

export function createLottiePlayer(deps: LottiePlayerDeps) {
  // One fetch per file for the worker's lifetime; a failed fetch is dropped so the next play can retry.
  const files = new Map<string, Promise<string>>();
  const plays = new Map<number, Play>();

  const load = (src: string): Promise<string> => {
    let file = files.get(src);
    if (!file) {
      file = deps.fetch(src).then((res) => {
        if (!res.ok) throw new Error(`fetch ${res.status}`);
        return res.text();
      });
      files.set(src, file);
      file.catch(() => files.delete(src));
    }
    return file;
  };

  const drop = (p: Play) => {
    plays.delete(p.id);
    clearTimeout(p.timer);
    try {
      p.anim?.destroy();
    } catch {
      // Destroying a broken player must not hide the reply the page waits for.
    }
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
    drop(p);
    deps.post({ type: 'failed', id: p.id, reason: error instanceof Error ? error.message : String(error) });
  };

  // Self-driven loop: the frame shown follows elapsed time at the file's own rate, drawn at most 60 times a second.
  const tick = (p: Play) => {
    if (plays.get(p.id) !== p || !p.anim || p.pausedAt !== null) return;
    try {
      const t = deps.now();
      p.firstAt ??= t;
      const last = Math.max(0, p.anim.totalFrames - 1);
      const rate = p.anim.duration > 0 ? p.anim.totalFrames / p.anim.duration : 60;
      const frame = Math.max(0, ((t - p.cycleAt) / 1000) * rate);
      const atEnd = frame >= last;
      if (p.lastTickAt !== null) p.maxGapMs = Math.max(p.maxGapMs, t - p.lastTickAt);
      p.lastTickAt = t;
      p.anim.setFrame(atEnd ? last : frame);
      p.drawMs += deps.now() - t;
      p.frames++;
      p.frameTimes?.push(t);
      const next = p.firstAt + p.frames * FRAME_MS;
      if (atEnd) {
        if (!p.loop) return end(p);
        // The next drawn frame is frame 0 of the next pass.
        p.cycleAt = next;
      }
      p.timer = setTimeout(() => tick(p), Math.max(0, next - deps.now()));
    } catch (error) {
      fail(p, error);
    }
  };

  const play = async (msg: Extract<WorkerRequest, { type: 'play' }>) => {
    const old = plays.get(msg.id);
    if (old) drop(old);
    const p: Play = { id: msg.id, loop: msg.loop, anim: null, timer: undefined, frames: 0, firstAt: null, cycleAt: 0, drawMs: 0, lastTickAt: null, maxGapMs: 0,
      pausedAt: null, frameTimes: deps.recordFrames ? [] : null };
    plays.set(msg.id, p);
    try {
      msg.canvas.width = msg.width;
      msg.canvas.height = msg.height;
      const data = await load(msg.src);
      if (plays.get(p.id) !== p) return;
      const anim = deps.create({
        canvas: msg.canvas,
        data,
        autoplay: false,
        loop: false,
        renderConfig: { autoResize: false, freezeOnOffscreen: false, devicePixelRatio: msg.dpr },
      });
      p.anim = anim;
      const start = () => {
        if (plays.get(p.id) !== p || p.timer !== undefined || p.firstAt !== null) return;
        p.cycleAt = deps.now();
        tick(p);
      };
      anim.addEventListener('load', start);
      anim.addEventListener('loadError', (e) => fail(p, e.error ?? 'load error'));
      anim.addEventListener('renderError', (e) => fail(p, e.error ?? 'render error'));
      if (anim.isLoaded) start();
    } catch (error) {
      fail(p, error);
    }
  };

  // cached-blit-shared: one loaded animation per (src, size), kept for the worker's lifetime, drawn frame by frame and handed
  // back as transferred ImageBitmaps. The page caches them; the worker keeps none.
  const rasters = new Map<string, Promise<{ anim: LottieAnimation; canvas: OffscreenCanvas }>>();
  const raster = (src: string, width: number, height: number) => {
    const key = `${src}|${width}x${height}`;
    let r = rasters.get(key);
    if (!r) {
      r = load(src).then((data) => new Promise((resolve, reject) => {
        const canvas = (deps.offscreen ?? ((w, h) => new OffscreenCanvas(w, h)))(width, height);
        const anim = deps.create({ canvas, data, autoplay: false, loop: false, renderConfig: { autoResize: false, freezeOnOffscreen: false, devicePixelRatio: 1 } });
        anim.addEventListener('loadError', (e) => reject(e.error ?? new Error('load error')));
        if (anim.isLoaded) resolve({ anim, canvas });
        else anim.addEventListener('load', () => resolve({ anim, canvas }));
      }));
      rasters.set(key, r);
      r.catch(() => rasters.delete(key));
    }
    return r;
  };
  const frames = async (msg: Extract<WorkerRequest, { type: 'frames' }>) => {
    try {
      const { anim, canvas } = await raster(msg.src, msg.width, msg.height);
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
    clearTimeout(p.timer);
    p.timer = undefined;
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
      }
    },
  };
}
