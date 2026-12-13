/**
 * The generic effect a tap or a long press plays while its animation clip is not on the device yet (react asset sync): the still pops
 * and a few copies of it fly out and fade. Code-drawn from the still alone, so it needs no download; once the clip is saved the next
 * play uses it. Web Animations on `transform` and `opacity` only (the compositor draws it, no layout, no canvas).
 *
 * Nothing is played (null) under `prefers-reduced-motion: reduce`, in a browser without `Element.animate`, or without a still to copy:
 * the caller then behaves as it did with no effect at all (the still stays).
 */

export const BURST_PARTICLES = 6;
/** The still's pop (scale 1 → 1.5 → 1) and the copies' flight, in ms. */
export const BURST_POP_MS = 400;
export const BURST_FLY_MS = 600;
const POP_SCALE = 1.5;

export interface BurstOptions {
  /** The surface the copies are mounted in: centred on the still (the play's host). */
  host: HTMLElement;
  /** The drawn still (the pill's icon): copied, never moved. */
  still: Element | null;
  /** The still's CSS px. */
  size: number;
  /** How far a copy flies from the centre, CSS px (about three quarters of the host's half-width). */
  radius: number;
  /** Every animation ran to its end (not called after `cancel`). */
  onEnd(): void;
}

export interface Burst {
  /** Stops the animations and removes the copies; `onEnd` is not called. */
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

/** Starts the burst, or returns null when it cannot or must not play. */
export function playFallbackBurst(opts: BurstOptions): Burst | null {
  const { host, still, size, radius } = opts;
  if (!still || !canBurst() || reducedMotion()) return null;

  const copies: HTMLElement[] = [];
  const animations: Animation[] = [];
  let cancelled = false;
  const clear = () => {
    for (const a of animations) {
      try { a.cancel(); } catch { /* already gone */ }
    }
    for (const c of copies) c.remove();
  };

  try {
    const pop = copyOf(still, size);
    copies.push(pop);
    host.append(pop);
    animations.push(pop.animate(
      [{ transform: 'scale(1)' }, { transform: `scale(${POP_SCALE})`, offset: 0.4 }, { transform: 'scale(1)' }],
      { duration: BURST_POP_MS, easing: 'ease-out' },
    ));
    for (let i = 0; i < BURST_PARTICLES; i++) {
      const angle = (2 * Math.PI * i) / BURST_PARTICLES - Math.PI / 2;
      const dx = Math.round(Math.cos(angle) * radius);
      const dy = Math.round(Math.sin(angle) * radius);
      const particle = copyOf(still, size);
      copies.push(particle);
      host.append(particle);
      animations.push(particle.animate(
        [
          { transform: 'translate(0px, 0px) scale(0.5)', opacity: 1 },
          { transform: `translate(${dx}px, ${dy}px) scale(0.25)`, opacity: 0 },
        ],
        { duration: BURST_FLY_MS, easing: 'ease-out', fill: 'forwards' },
      ));
    }
  } catch {
    clear();
    return null;
  }

  // The play ends when the slowest animation does; a cancel (ours, or the browser's) rejects `finished` and ends nothing.
  void Promise.all(animations.map((a) => a.finished)).then(() => {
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
