import { useEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';

/** A button that opens a small popover (the theme menu, the account card). On open, focus goes to what `focusIn` picks
 * inside the popover; Escape closes it and returns focus to the button; an outside click or focus leaving the whole
 * control closes it. Spread `rootProps` on the element that holds both the button and the popover. `focusIn` should be a
 * stable function (declared at module level). */
export function usePopover(focusIn: (popover: HTMLElement) => HTMLElement | null) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open && popover.current) focusIn(popover.current)?.focus();
  }, [open, focusIn]);

  // An outside click closes it.
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'Escape' && open) {
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    }
  }

  // Focus leaving the whole control (not moving between its button and the popover) closes it.
  function onBlur(event: FocusEvent) {
    if (open && !root.current?.contains(event.relatedTarget as Node | null) && event.relatedTarget !== null) setOpen(false);
  }

  return {
    open,
    toggle: () => setOpen((o) => !o),
    button,
    popover,
    rootProps: { ref: root, onKeyDown, onBlur },
  };
}
