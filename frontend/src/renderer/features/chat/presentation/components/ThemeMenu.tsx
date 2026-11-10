import { useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';

export type ThemeChoice = 'system' | 'light' | 'dark';

const CHOICES: readonly { value: ThemeChoice; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

/** A gear button that opens a small "Theme" popover. A radio group, so more settings can join it later. */
export function ThemeMenu({ value, onChange, error = null }: { value: ThemeChoice; onChange(theme: ThemeChoice): void; error?: string | null }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const titleId = useId();

  // Focus goes to the checked radio on open.
  useEffect(() => {
    if (open) popover.current?.querySelector<HTMLInputElement>('input:checked')?.focus();
  }, [open]);

  // An outside click closes it.
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  function closeAndReturn() {
    setOpen(false);
    button.current?.focus();
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'Escape' && open) {
      event.stopPropagation();
      closeAndReturn();
    }
  }

  // Focus leaving the whole control (not moving between its button and radios) closes it.
  function onBlur(event: FocusEvent) {
    if (open && !root.current?.contains(event.relatedTarget as Node | null) && event.relatedTarget !== null) setOpen(false);
  }

  return (
    <div className="theme-menu" ref={root} onKeyDown={onKeyDown} onBlur={onBlur}>
      <button
        ref={button}
        type="button"
        className="chat-rail-btn"
        aria-label="Settings"
        title="Settings"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="10" cy="10" r="2.6" />
          <path d="M10 2.8v1.9M10 15.3v1.9M17.2 10h-1.9M4.7 10H2.8M15.1 4.9l-1.3 1.3M6.2 13.8l-1.3 1.3M15.1 15.1l-1.3-1.3M6.2 6.2 4.9 4.9" />
        </svg>
      </button>
      {open && (
        <div ref={popover} role="dialog" aria-labelledby={titleId} className="theme-popover">
          <div role="radiogroup" aria-labelledby={titleId} className="theme-group">
            <span id={titleId} className="theme-title">Theme</span>
            {CHOICES.map((choice) => (
              <label key={choice.value} className="theme-choice">
                <input type="radio" name="theme" value={choice.value} checked={value === choice.value} onChange={() => onChange(choice.value)} />
                {choice.label}
              </label>
            ))}
          </div>
          {error && <p role="alert">{error}</p>}
        </div>
      )}
    </div>
  );
}
