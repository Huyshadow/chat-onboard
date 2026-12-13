import { useEffect, useMemo, useRef, type RefObject, type UIEvent } from 'react';
import { anchoredScrollTop, isNearBottom } from './scroll';

export interface ScrollAnchor {
  readonly atBottom: { readonly current: boolean };
  onScroll(event: UIEvent<HTMLElement>): void;
  /** Call right before prepending older messages, so the next settle() keeps the reader's line in place. */
  captureAnchor(): void;
  /**
   * Call after the rows were written to the DOM and before paint. `ownSend`: the key of the newest row when it is my
   * unsent message; a new one brings the reader down to it even when they were scrolled up.
   */
  settle(ownSend?: string | null): void;
  onMediaLoad(): void;
}

export function useScrollAnchor(list: RefObject<HTMLElement | null>): ScrollAnchor {
  const atBottom = useRef(true);
  const anchor = useRef<{ scrollTop: number; scrollHeight: number } | null>(null);
  const followed = useRef<string | null>(null);

  // The list's own height changes too (the composer grows with its text, the window resizes); a reader at the
  // bottom should stay there rather than find the newest message slid under the dock.
  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (atBottom.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [list]);

  return useMemo(
    () => ({
      atBottom,
      onScroll(event) {
        atBottom.current = isNearBottom(event.currentTarget);
      },
      captureAnchor() {
        const el = list.current;
        if (el) anchor.current = { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight };
      },
      settle(ownSend) {
        const el = list.current;
        if (!el) return;
        // Pressing Send means "show me what I sent": once per send, so its save and ACK don't pull the reader back.
        if (ownSend && ownSend !== followed.current) {
          followed.current = ownSend;
          atBottom.current = true;
        }
        if (anchor.current) {
          el.scrollTop = anchoredScrollTop(anchor.current, el.scrollHeight);
          anchor.current = null;
        } else if (atBottom.current) {
          el.scrollTop = el.scrollHeight;
        }
      },
      // An image's height is unknown until it loads; without this a reader at the bottom is left above the newest message.
      // Stable identity: AttachmentView's effect depends on it, and a new function per render would re-scroll on every keystroke.
      onMediaLoad() {
        const el = list.current;
        if (el && atBottom.current) el.scrollTop = el.scrollHeight;
      },
    }),
    [list],
  );
}
