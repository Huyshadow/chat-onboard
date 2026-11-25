import { useEffect, useState, type RefObject } from 'react';

/** The window is on screen and the person is in it: the page-level half of `conversation.ts`'s `seen()`, plus focus. */
const windowActive = () => document.visibilityState === 'visible' && document.hasFocus();

/**
 * Whether a react pill is seen (spec 5.6, diagram C4 "pill in view, window active"): at least half of it is on
 * screen (IntersectionObserver, threshold 0.5) AND the window is visible and focused. The conversation-level
 * `seen()` alone is not enough: it says the conversation is shown, not that this row is. Off while `enabled` is
 * false, so pills with nothing to play observe nothing.
 */
export function usePillSeen(ref: RefObject<Element | null>, enabled: boolean): boolean {
  const [inView, setInView] = useState(false);
  const [active, setActive] = useState(windowActive);

  useEffect(() => {
    const el = ref.current;
    if (!enabled || !el || typeof IntersectionObserver === 'undefined') {
      setInView(false);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const last = entries.at(-1);
        if (last) setInView(last.isIntersecting && last.intersectionRatio >= 0.5);
      },
      { threshold: 0.5 },
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
      setInView(false);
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

  return enabled && inView && active;
}
