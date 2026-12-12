// Test harness only (built when observing is on): the page's reaction renderer, seen by the observer. A decorator, so the renderer itself
// is unchanged and, with observing off, nothing wraps it.
//
//   anim.start   {renderer, requested, started, skipped}                          a play was taken
//   anim.end     {renderer, requested, started, skipped, dropped_frames, max_frame_ms}   it ended (or was stopped / failed)
//   worker.render {ms, renderer}                                                   what the worker spent drawing that play
//
// The counters are cumulative since the renderer was made, as `stats()` is: `requested` is every `play()`, `started` those the renderer took,
// `skipped` those it refused (reduced motion, the cap, no worker: the static image shows) and those that failed. `dropped_frames` is the
// frames a 60 fps play should have drawn in its `ms` and did not; `max_frame_ms` is the worker's longest gap between two frames, and
// `worker.render.ms` the time it spent inside the draw calls: both are left out when the renderer does not measure them.
import type { ReactObserver } from '@shared/observe/event';
import { round1 } from '@shared/round';
import type { PlayHandle, PlayRequest, ReactionRenderer, RendererKind, RendererStats } from '../core/renderer';

const FRAME_MS = 1000 / 60;

/** The renderer the page uses: wrapped when observing is on, the renderer itself otherwise. */
export const withObservation = (renderer: ReactionRenderer, observe: ReactObserver | undefined): ReactionRenderer =>
  observe ? new ObservedRenderer(renderer, observe) : renderer;

export class ObservedRenderer implements ReactionRenderer {
  private requested = 0;
  private started = 0;
  private skipped = 0;

  constructor(private readonly inner: ReactionRenderer, private readonly observe: ReactObserver) {}

  get kind(): RendererKind {
    return this.inner.kind;
  }

  get readsParts(): boolean | undefined {
    return this.inner.readsParts;
  }

  play(r: PlayRequest): PlayHandle | null {
    this.requested += 1;
    const handle = this.inner.play(r);
    if (!handle) {
      this.skipped += 1;
      return null;
    }
    this.started += 1;
    this.observe.emit('anim.start', { renderer: this.kind, requested: this.requested, started: this.started, skipped: this.skipped });
    void handle.done.then((res) => {
      if (res.outcome === 'failed') this.skipped += 1;
      this.observe.emit('anim.end', {
        renderer: this.kind, requested: this.requested, started: this.started, skipped: this.skipped,
        dropped_frames: res.ms > 0 ? Math.max(0, Math.round(res.ms / FRAME_MS) - res.frames) : 0,
        ...(res.maxFrameMs !== undefined && { max_frame_ms: round1(res.maxFrameMs) }),
      });
      if (res.drawMs !== undefined) this.observe.emit('worker.render', { ms: round1(res.drawMs), renderer: this.kind });
    });
    return handle;
  }

  warm(): void {
    this.inner.warm?.();
  }

  stats(): RendererStats {
    return this.inner.stats();
  }

  dispose(): void {
    this.inner.dispose();
  }
}
