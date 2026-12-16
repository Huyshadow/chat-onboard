import { z } from 'zod/mini';
import type { WorkerClock } from '@shared/reaction-config';

// Page ↔ animation worker messages. Requests are built by the page itself, so they are plain types; replies
// cross back from the worker and are parsed, as the search worker's are.

/**
 * Draw `src` on the transferred canvas (thorvg-main: the page's own canvas). `width`/`height` are pixels (CSS size × dpr).
 * `clock`: what paces the frames, the worker's requestAnimationFrame or a timer (REACTION_WORKER_CLOCK); no clock = timer.
 */
export type PlayMsg = {
  type: 'play'; id: number; canvas: OffscreenCanvas | HTMLCanvasElement; src: string; width: number; height: number; dpr: number; loop: boolean;
  clock?: WorkerClock;
  /** The clip's JSON as text, for a file the page holds (a downloaded react part): the worker uses it and does not fetch `src`. */
  data?: string;
};
/** The interaction policy: draw nothing for play `id` until `resume`; the clip then continues where it paused. */
export type PauseMsg = { type: 'pause' | 'resume'; id: number };
/** Drop play `id`; the worker answers nothing more for it. */
export type StopMsg = { type: 'stop'; id: number };
export type StillMsg = { type: 'still'; id: number; data: string };
/** cached-blit-shared: rasterize frames from..from+count-1 of `src` at width × height px and send each back as an ImageBitmap. */
export type FramesMsg = { type: 'frames'; id: number; src: string; width: number; height: number; from: number; count: number };
/** The power ladder: keep at most `maxLoaded` clips loaded (idle ones above it are destroyed now). */
export type LimitMsg = { type: 'limit'; maxLoaded: number };
export type WorkerRequest = PlayMsg | StopMsg | StillMsg | PauseMsg | FramesMsg | LimitMsg;

// zod's instanceof would read the ImageBitmap global at load, which node test runs do not have.
const isBitmap = (v: unknown): v is ImageBitmap => typeof v === 'object' && v !== null && typeof (v as ImageBitmap).close === 'function'
  && typeof (v as ImageBitmap).width === 'number';

// ended: played through (loop false) or stopped; frames/ms = frames drawn and time since the first frame.
export const WorkerReply = z.discriminatedUnion('type', [
  // draw_ms / max_frame_ms: what the worker measured of the play (left out when it drew nothing).
  z.object({ type: z.literal('ended'), id: z.number(), frames: z.number(), ms: z.number(), draw_ms: z.optional(z.number()), max_frame_ms: z.optional(z.number()),
    // frame_times: when each frame was drawn (performance.now()), main-thread harness only.
    frame_times: z.optional(z.array(z.number())) }),
  z.object({ type: z.literal('failed'), id: z.number(), reason: z.string() }),
  // The play's first frame is on its canvas: until then the page keeps the still icon showing (a cold worker may wait for its wasm).
  z.object({ type: z.literal('drawn'), id: z.number() }),
  z.object({ type: z.literal('still'), id: z.number(), png: z.instanceof(Blob) }),
  // One rasterized frame of a `frames` request (cached-blit-shared); `total` frames in the clip at `fps`.
  z.object({ type: z.literal('frame'), id: z.number(), index: z.number(), total: z.number(), fps: z.number(), bitmap: z.custom<ImageBitmap>(isBitmap) }),
]);
export type WorkerReply = z.infer<typeof WorkerReply>;
