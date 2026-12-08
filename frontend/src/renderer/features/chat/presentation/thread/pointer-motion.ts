// Did the pointer move onto this bubble, or did the bubble move under a still pointer? Hovering a bubble opens its reaction
// bar (A0 → A1). In a chat that follows the bottom, new messages push the rows up under a pointer that is not moving, and
// the browser sends `pointerenter` to each bubble that arrives under it: every arrival opened a new bar (one bar at a time
// closes the last) and its six hover clips played again, several times a second in a busy group (renderer bench, 7 Dec).
// A bubble's hover opens the bar only when the pointer itself moved: its position changed since the last move seen, or it
// moved within RECENT_MS. A browser's own move after a scroll keeps the position, so it never counts as moving.

/** A pointer that moved this recently is still moving: a row that slides under it while the hand moves is still a hover. */
const RECENT_MS = 150;

interface Point { clientX: number; clientY: number }
interface MoveSource { addEventListener(type: 'pointermove', fn: (e: Point) => void, opts?: AddEventListenerOptions): void }

export function createPointerMotion(doc: MoveSource, now: () => number) {
  let last: { x: number; y: number; at: number } | null = null;
  let installed = false;
  return {
    /** Starts listening, once (capture, passive: it never changes a move). */
    install(): void {
      if (installed) return;
      installed = true;
      doc.addEventListener('pointermove', (e) => {
        if (last && last.x === e.clientX && last.y === e.clientY) return;
        last = { x: e.clientX, y: e.clientY, at: now() };
      }, { capture: true, passive: true });
    },
    movedOnto(e: Point): boolean {
      if (!last) return true;
      if (last.x !== e.clientX || last.y !== e.clientY) return true;
      return now() - last.at <= RECENT_MS;
    },
  };
}

/** The page's one tracker (MessageRow installs it on mount). */
export const pointerMotion = createPointerMotion(
  { addEventListener: (type, fn, opts) => globalThis.document?.addEventListener(type, fn as unknown as EventListener, opts) },
  () => performance.now(),
);
