// ONE requestAnimationFrame loop shared by every play of a renderer that draws on the main thread itself (js-sprite,
// cached-blit-shared), instead of one loop per play. A callback returns false to leave; the loop stops when none is left.

export interface FrameTicker {
  /** Runs `fn(now)` once per frame until it returns false or the returned function is called. */
  add(fn: (now: number) => boolean): () => void;
}

export function createFrameTicker(raf: (cb: FrameRequestCallback) => number = (cb) => requestAnimationFrame(cb)): FrameTicker {
  const fns = new Set<(now: number) => boolean>();
  let running = false;
  const loop = (t: number) => {
    for (const fn of [...fns]) {
      if (!fns.has(fn)) continue;
      let keep = false;
      try {
        keep = fn(t);
      } catch {
        // one broken play must not stop the others
      }
      if (!keep) fns.delete(fn);
    }
    if (fns.size > 0) raf(loop);
    else running = false;
  };
  return {
    add(fn) {
      fns.add(fn);
      if (!running) {
        running = true;
        raf(loop);
      }
      return () => { fns.delete(fn); };
    },
  };
}

let shared: FrameTicker | null = null;
/** The page's one ticker. */
export const pageTicker = (): FrameTicker => (shared ??= createFrameTicker());
