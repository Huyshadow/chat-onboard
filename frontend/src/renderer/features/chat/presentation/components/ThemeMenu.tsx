import { useId } from 'react';
import { usePopover } from '../hooks/usePopover';

export type ThemeChoice = 'system' | 'light' | 'dark';

const CHOICES: readonly { value: ThemeChoice; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

/** Focus goes to the checked radio on open. */
const checkedRadio = (popover: HTMLElement) => popover.querySelector<HTMLInputElement>('input:checked');

/** A gear button that opens a small "Theme" popover. A radio group, so more settings can join it later. */
export function ThemeMenu({ value, onChange, error = null }: { value: ThemeChoice; onChange(theme: ThemeChoice): void; error?: string | null }) {
  const { open, toggle, button, popover, rootProps } = usePopover(checkedRadio);
  const titleId = useId();

  return (
    <div className="theme-menu" {...rootProps}>
      <button
        ref={button}
        type="button"
        className="chat-rail-btn"
        aria-label="Settings"
        title="Settings"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={toggle}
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
