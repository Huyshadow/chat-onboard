import { z } from 'zod/mini';

// Page ↔ animation worker messages. Requests are built by the page itself, so they are plain types; replies
// cross back from the worker and are parsed, as the search worker's are.

/** Draw `src` on the transferred canvas (thorvg-main: the page's own canvas). `width`/`height` are pixels (CSS size × dpr). */
export type PlayMsg = { type: 'play'; id: number; canvas: OffscreenCanvas | HTMLCanvasElement; src: string; width: number; height: number; dpr: number; loop: boolean };
/** The interaction policy: draw nothing for play `id` until `resume`; the clip then continues where it paused. */
export type PauseMsg = { type: 'pause' | 'resume'; id: number };
/** Drop play `id`; the worker answers nothing more for it. */
export type StopMsg = { type: 'stop'; id: number };
export type StillMsg = { type: 'still'; id: number; data: string };
export type WorkerRequest = PlayMsg | StopMsg | StillMsg | PauseMsg;

// ended: played through (loop false) or stopped; frames/ms = frames drawn and time since the first frame.
export const WorkerReply = z.discriminatedUnion('type', [
  // draw_ms / max_frame_ms: what the worker measured of the play (left out when it drew nothing).
  z.object({ type: z.literal('ended'), id: z.number(), frames: z.number(), ms: z.number(), draw_ms: z.optional(z.number()), max_frame_ms: z.optional(z.number()),
    // frame_times: when each frame was drawn (performance.now()), main-thread harness only.
    frame_times: z.optional(z.array(z.number())) }),
  z.object({ type: z.literal('failed'), id: z.number(), reason: z.string() }),
  z.object({ type: z.literal('still'), id: z.number(), png: z.instanceof(Blob) }),
]);
export type WorkerReply = z.infer<typeof WorkerReply>;
