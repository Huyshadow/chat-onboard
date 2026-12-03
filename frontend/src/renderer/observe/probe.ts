// A tiny seam between the Page's observer (built in the chat-access factories) and presentation hooks that have no access object to
// carry it: `useOpenConvObserve` asks it to time a conversation switch. Set only when observing is on; unset, every call is a no-op.
import type { ReactObserver } from '@shared/observe/event';

let observer: ReactObserver | undefined;
// performance.now() of the last click the sampler saw (capture phase, before the page's own handlers ran).
let lastClickAt: number | undefined;

export function notePageClick(at: number): void {
  lastClickAt = at;
}

/** The page's observer, or undefined while observing is off. Called by the factory that builds it. */
export function setPageProbe(next: ReactObserver | undefined): void {
  observer = next;
}

/** The page's observer for the pieces that are built lazily and have no access object (the reaction renderer); undefined while observing is off. */
export function pageProbe(): ReactObserver | undefined {
  return observer;
}

/**
 * A conversation was opened: `ui.open_conv {conv_id, switch_ms}`, where switch_ms runs from the click that chose it (when it was
 * within the last 2 s; else from now) to the next paint of the switched view. The messages load after it; this is the switch.
 * Returns a canceller for the effect's cleanup.
 */
export function pageConvOpened(convId: number): () => void {
  const obs = observer;
  if (!obs) return () => undefined;
  const perf = globalThis.performance;
  const now = perf.now();
  const from = lastClickAt !== undefined && now - lastClickAt < 2000 ? lastClickAt : now;
  let cancelled = false;
  const done = () => { if (!cancelled) obs.emit('ui.open_conv', { conv_id: convId, switch_ms: Math.round((perf.now() - from) * 10) / 10 }); };
  const raf = (globalThis as { requestAnimationFrame?: (cb: () => void) => number }).requestAnimationFrame;
  if (raf) raf(() => { setTimeout(done, 0); });
  else setTimeout(done, 0);
  return () => { cancelled = true; };
}
