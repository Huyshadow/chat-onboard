// One interface for every way of drawing a reaction animation. ThorVG in a worker is the default; others (a CSS
// renderer, for benchmarking) are classes behind the same interface, made by a `ReactionRendererFactory`, so a
// renderer can be swapped without touching the components.

import type { RendererKind, WorkerClock } from '@shared/reaction-config';

export type { RendererKind };
export type AnimSize = 'small' | 'big';
export type ReactionClipFile = 'hover.json' | 'center.json' | 'around.json' | 'effect.json' | 'activate.json';

// The renderer owns its drawing surface: it mounts it inside `host` (ThorVG: a fresh <canvas>; CSS: its own
// elements) and removes it when the play ends, stops or fails. Callers never create canvases.
export interface PlayRequest {
  host: HTMLElement;
  reactKey: string;
  file: ReactionClipFile;
  src: string;
  /**
   * The clip's JSON as text, when the page already holds it (a downloaded react part: no network, no `media:` fetch). `src` is then only
   * its name (cache key). Only the ThorVG worker renderers take it; the bench renderers still fetch `src`. Not needed when the renderer
   * `readsParts` and `src` is the part's `r/<sha256>`.
   */
  data?: string;
  /** CSS pixels; the renderer scales by dpr itself. */
  width: number;
  height: number;
  loop: boolean;
  size: AnimSize;
  /** Big plays sharing a group (effect + activate of one long press) run together; a new group replaces them. */
  group?: string;
}
export interface PlayResult {
  outcome: 'ended' | 'stopped' | 'failed';
  frames: number;
  ms: number;
  /** The worker's own measures (harness only; absent from a renderer that does not take them): time spent in draw calls, and the longest gap between two frames, both ms. */
  drawMs?: number;
  maxFrameMs?: number;
  /** The renderer cannot count the frames it drew (tlottie): `frames` is 0 and the bench takes play fps from the trace or reports it missing. */
  framesUnmeasured?: true;
  /** Harness only: performance.now() of every frame a main-thread renderer drew, for the freeze-during-input measure. */
  frameTimes?: number[];
  /** cached-blit-shared: true when the play had to ask the worker for its frames, false when it drew from the cache. */
  firstPlay?: boolean;
}
/** `done` never rejects: a failure is an outcome, and the caller shows the static image. */
export interface PlayHandle {
  stop(): void;
  done: Promise<PlayResult>;
  /** Resolves once the first frame is drawn (the ThorVG worker renderers); never, for a play that ends without one. Absent: the
   * renderer draws at once, or cannot tell. The caller keeps the still icon until then, so a cold worker shows no blank. */
  drawn?: Promise<void>;
  /** The interaction policy (REACTION_INTERACT_STOP): no frame is drawn between pause() and resume(), and the clip continues where it paused. */
  pause?(): void;
  resume?(): void;
}
/** Plays running now (`small`, `big`) and refusals/failures since the renderer was made. */
/** `workers` / `peakWorkers`: the worker pool now and at its largest (worker renderers only). */
export interface RendererStats {
  small: number; big: number; refused: number; failed: number; workers?: number; peakWorkers?: number;
  /** How busy the drawing is now, 0..1: the worker pool's load over what its largest size carries, or the small cap's use on the main thread. */
  busy?: number;
}

/** At most this many small plays run at once in any renderer; a play past it is refused (null). */
export const SMALL_CAP = 40;

export interface ReactionRenderer {
  readonly kind: RendererKind;
  /**
   * Its player reads a downloaded part itself when `src` is the part's `r/<sha256>` and no `data` comes (web: from Cache Storage, in
   * the animation worker). Absent: the page must send the JSON as `data`.
   */
  readonly readsParts?: boolean;
  /** null = not played (reduced motion, cap reached, renderer unavailable): show the static image. Never throws. */
  play(r: PlayRequest): PlayHandle | null;
  /** Starts what the first play needs (a worker pool) ahead of it, so the first picker open does not pay for it. Optional, idempotent. */
  warm?(): void;
  stats(): RendererStats;
  /** The power ladder (power-ladder.ts): limits for the plays that start from now on. Optional: a renderer without it keeps its own. */
  limit?(limits: RenderLimits): void;
  dispose(): void;
}

/** `smallCap` replaces SMALL_CAP; `maxLoaded`: clips each worker keeps loaded; `addWorkers` false = no worker past the fixed pool. */
export interface RenderLimits {
  smallCap: number;
  maxLoaded: number;
  addWorkers: boolean;
}

export interface RendererOptions {
  reducedMotion?: () => boolean;
  dpr?: () => number;
  log?: (event: string, f?: object) => void;
  /** REACTION_WORKERS: the animation worker pool size; 0 = the same engine on the main thread. */
  workers?: number;
  /** REACTION_WORKERS_MAX: above `workers`, the pool grows under a wave of plays up to this many and shrinks when idle. */
  maxWorkers?: number;
  /** The load/bench harness (window.__REACTION_LOAD_E2E__, read by the page entry): main-thread renderers record each frame's time in `PlayResult.frameTimes`. */
  harness?: boolean;
  /** REACTION_WORKER_CLOCK: what paces a worker play's frames (worker renderers only). */
  workerClock?: WorkerClock;
}
