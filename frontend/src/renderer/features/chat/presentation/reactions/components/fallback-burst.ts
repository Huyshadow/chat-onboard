/**
 * What a tap or a long press plays while its animation clip is not on the device yet (react asset sync): the still itself, zoomed
 * to about the size the real play draws at (a tap: its `center`; a long press: bigger than the big play's square, ZOOM_BIG_PX), held a
 * moment, then back and gone.
 * Code-drawn from the still alone, so it needs no download; once the clip is saved the next play uses it. Web Animations on
 * `transform` and `opacity` only (the compositor draws it, no layout, no canvas). The still is a small image (72 px), so the big zoom
 * is a little soft; it shows only while the clip is missing.
 *
 * Nothing is played (null) under `prefers-reduced-motion: reduce`, in a browser without `Element.animate`, or without a still to copy:
 * the caller then behaves as it did with no effect at all (the still stays).
 */

/** A long press's zoom, CSS px: bigger than the real big play's square (BIG_PX, 112), which has its effect layer spreading around it
 * and this has the still alone. */
export const ZOOM_BIG_PX = 160;
/** The zoom's length, ms: grow, hold, shrink and fade. A long press's is longer, like its clip. */
export const ZOOM_TAP_MS = 450;
export const ZOOM_BIG_MS = 900;
/** A hover's zoom (the pointer on a picker tile whose `hover` clip is missing): a gentle grow, ZOOM_HOVER_SCALE, and back, no fade. */
export const ZOOM_HOVER_SCALE = 1.3;
export const ZOOM_HOVER_MS = 700;

export interface BurstOptions {
  /** The surface the copy is mounted in: centred on the still (the play's host). */
  host: HTMLElement;
  /** The drawn still (the pill's icon): copied, never moved. */
  still: Element | null;
  /** The still's CSS px. */
  size: number;
  /** The CSS px the copy grows to: ZOOM_BIG_PX for a long press, the tap's `center` size for a tap. */
  zoomPx: number;
  /** How long the zoom runs, ms (ZOOM_TAP_MS or ZOOM_BIG_MS). */
  durationMs: number;
  /** false: the copy stays opaque as it shrinks back (a hover: the still takes over at the same size). Default true. */
  fade?: boolean;
  /** The animation ran to its end (not called after `cancel`). */
  onEnd(): void;
}

export interface Burst {
  /** Stops the animation and removes the copy; `onEnd` is not called. */
  cancel(): void;
}

const reducedMotion = (): boolean => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

/** Whether this browser can run the burst (`Element.animate`). */
export const canBurst = (): boolean => typeof Element !== 'undefined' && typeof Element.prototype.animate === 'function';

/** The copy of the still: same markup, drawn above the original, centred in the host. */
function copyOf(still: Element, size: number): HTMLElement {
  const copy = still.cloneNode(true) as HTMLElement;
  copy.removeAttribute('data-react-key');
  copy.style.width = `${size}px`;
  copy.style.height = `${size}px`;
  copy.style.display = 'block';
  copy.style.willChange = 'transform, opacity';
  copy.style.pointerEvents = 'none';
  return copy;
}

/** Starts the zoom, or returns null when it cannot or must not play. */
export function playFallbackBurst(opts: BurstOptions): Burst | null {
  const { host, still, size, zoomPx, durationMs, fade = true } = opts;
  if (!still || !canBurst() || reducedMotion()) return null;

  let copy: HTMLElement | null = null;
  let animation: Animation | null = null;
  let cancelled = false;
  const clear = () => {
    try { animation?.cancel(); } catch { /* already gone */ }
    copy?.remove();
  };

  try {
    copy = copyOf(still, size);
    host.append(copy);
    const scale = Math.max(1, zoomPx / size);
    animation = copy.animate(
      [
        { transform: 'scale(1)', opacity: 1 },
        { transform: `scale(${scale})`, opacity: 1, offset: 0.3, easing: 'ease-in-out' },
        { transform: `scale(${scale})`, opacity: 1, offset: 0.7 },
        { transform: 'scale(1)', opacity: fade ? 0 : 1 },
      ],
      { duration: durationMs, easing: 'ease-out', fill: 'forwards' },
    );
  } catch {
    clear();
    return null;
  }

  // A cancel (ours, or the browser's) rejects `finished` and ends nothing.
  void animation.finished.then(() => {
    if (cancelled) return;
    clear();
    opts.onEnd();
  }, () => undefined);

  return {
    cancel() {
      if (cancelled) return;
      cancelled = true;
      clear();
    },
  };
}
