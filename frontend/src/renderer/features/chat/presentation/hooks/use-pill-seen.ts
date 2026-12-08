import { useEffect, useState, type RefObject } from 'react';

/** The window is on screen and the person is in it: the page-level half of `conversation.ts`'s `seen()`, plus focus. */
const windowActive = () => document.visibilityState === 'visible' && document.hasFocus();

export interface PillView {
  /** At least half of the pill is on screen and the window is active. */
  seen: boolean;
  /** Since when `seen` has held without a break (Date.now()); null while not seen. The dwell counts from here (receive-rules.ts). */
  seenSince: number | null;
  /** Since when no part of the pill has been on screen; null while any part is. A running received play stops after a while of it. */
  offSince: number | null;
}

/**
 * Whether a react pill is seen (spec 5.6, diagram C4 "pill in view, window active"): at least half of it is on
 * screen (IntersectionObserver, threshold 0.5) AND the window is visible and focused. The conversation-level
 * `seen()` alone is not enough: it says the conversation is shown, not that this row is. The observer also watches
 * threshold 0, so the pill knows when it is fully off screen. Off while `enabled` is false, so pills with nothing to
 * play observe nothing.
 */
export function usePillSeen(ref: RefObject<Element | null>, enabled: boolean): PillView {
  const [inView, setInView] = useState(false);
  const [offSince, setOffSince] = useState<number | null>(null);
  const [active, setActive] = useState(windowActive);

  useEffect(() => {
    const el = ref.current;
    if (!enabled || !el || typeof IntersectionObserver === 'undefined') {
      setInView(false);
      setOffSince(null);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const last = entries.at(-1);
        if (!last) return;
        setInView(last.isIntersecting && last.intersectionRatio >= 0.5);
        const off = !last.isIntersecting || last.intersectionRatio === 0;
        setOffSince((since) => (off ? since ?? Date.now() : null));
      },
      { threshold: [0, 0.5] },
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
      setInView(false);
      setOffSince(null);
    };
  }, [ref, enabled]);

  useEffect(() => {
    if (!enabled) return;
    const update = () => setActive(windowActive());
    update();
    document.addEventListener('visibilitychange', update);
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    return () => {
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
    };
  }, [enabled]);

  const seen = enabled && inView && active;
  const [seenSince, setSeenSince] = useState<number | null>(null);
  useEffect(() => setSeenSince(seen ? Date.now() : null), [seen]);
  return { seen, seenSince: seen ? seenSince : null, offSince: enabled ? offSince : null };
}
