// One interface for every way of drawing a reaction animation. ThorVG in a worker is the default; others (a CSS
// renderer, for benchmarking) are classes behind the same interface, made by `ReactionRendererFactory`, so a
// renderer can be swapped without touching the components.

export type RendererKind = 'thorvg-worker' | 'css' | 'static';
export type AnimSize = 'small' | 'big';
export type ReactionClipFile = 'hover.json' | 'center.json' | 'around.json' | 'effect.json' | 'activate.json';

// The renderer owns its drawing surface: it mounts it inside `host` (ThorVG: a fresh <canvas>; CSS: its own
// elements) and removes it when the play ends, stops or fails. Callers never create canvases.
export interface PlayRequest {
  host: HTMLElement;
  reactKey: string;
  file: ReactionClipFile;
  src: string;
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
}
/** `done` never rejects: a failure is an outcome, and the caller shows the static image. */
export interface PlayHandle { stop(): void; done: Promise<PlayResult> }
/** Plays running now (`small`, `big`) and refusals/failures since the renderer was made. */
export interface RendererStats { small: number; big: number; refused: number; failed: number }

export interface ReactionRenderer {
  readonly kind: RendererKind;
  /** null = not played (reduced motion, cap reached, renderer unavailable): show the static image. Never throws. */
  play(r: PlayRequest): PlayHandle | null;
  stats(): RendererStats;
  dispose(): void;
}

export interface RendererOptions {
  reducedMotion?: () => boolean;
  dpr?: () => number;
  log?: (event: string, f?: object) => void;
}
