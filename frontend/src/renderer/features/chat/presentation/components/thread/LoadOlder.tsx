import { useEffect, useRef, type RefObject } from 'react';

/**
 * "Load older" at the top of a thread, shared by the desktop and the web. Chunked loading: when the top of the list
 * scrolls into view, the previous page is fetched; the button does the same for keyboard and assistive use.
 */
export function LoadOlder({ root, onLoad }: { root: RefObject<HTMLOListElement | null>; onLoad(): Promise<void> }) {
  const sentinel = useRef<HTMLLIElement>(null);

  // Chunked loading: when the top of the list scrolls into view, fetch the previous page.
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !root.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void onLoad();
      },
      { root: root.current, rootMargin: '200px 0px 0px 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [root, onLoad]);

  return (
    <>
      <li className="chat-older">
        <button type="button" className="btn-ghost" onClick={() => void onLoad()}>
          Load older messages
        </button>
      </li>
      <li ref={sentinel} aria-hidden="true" className="chat-sentinel" />
    </>
  );
}
