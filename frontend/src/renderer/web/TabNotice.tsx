import { useEffect, useRef, useState } from 'react';
import { PlatformTag } from '../features/chat/presentation/components/PlatformTag';
import { ThemeMenu, type ThemeChoice } from '../features/chat/presentation/components/ThemeMenu';
import { applyTheme, themeStore } from './themeStore';

/** `elsewhere`: this tab never held the chat. `displaced`: it did, and another tab took it. `error`: the Worker failed. */
export type TabNoticeVariant = 'elsewhere' | 'displaced' | 'error';

const COPY = {
  elsewhere: { heading: 'Chat is open in another tab', text: 'Only one tab can run the chat at a time.' },
  displaced: { heading: 'Chat moved to another tab', text: 'Using it here moves the chat back and puts the other tab on hold.' },
} as const;

/** What the browser shows instead of the chat when this tab cannot run it, drawn in the shell's frame (platform tag and
 * theme menu in the header) so it reads as part of the same app. It sits outside `WebChat`, so it keeps its own theme choice. */
export function TabNotice({ variant, message, onUseHere, onReload }: { variant: TabNoticeVariant; message?: string; onUseHere(): void; onReload(): void }) {
  const [theme, setTheme] = useState<ThemeChoice>(() => themeStore.read());
  const primary = useRef<HTMLButtonElement>(null);
  // The one thing to do here is the first thing a keyboard or screen reader lands on.
  useEffect(() => primary.current?.focus(), [variant]);

  function changeTheme(next: ThemeChoice) {
    themeStore.write(next);
    applyTheme(next);
    setTheme(next);
  }

  return (
    <main className="app-main">
      <section aria-label="Chat" className="chat tab-notice">
        <header className="chat-header">
          <span className="chat-header-text">
            <span className="chat-header-line">
              <strong className="chat-header-name">Chat</strong>
              <PlatformTag platform="browser" />
            </span>
          </span>
          <ThemeMenu value={theme} onChange={changeTheme} />
        </header>
        <div className="tab-notice-body">
          <div className="tab-notice-card" data-variant={variant}>
            <span className="tab-notice-mark" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                {variant === 'error' ? (
                  <>
                    <circle cx="12" cy="12" r="8.5" />
                    <path d="M12 7.5v5M12 16v.01" />
                  </>
                ) : (
                  <>
                    <rect x="3" y="6" width="13" height="11" rx="2" />
                    <path d="M8 6V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-1" />
                  </>
                )}
              </svg>
            </span>
            {variant === 'error' ? (
              <>
                <p role="alert">{message ?? 'Chat could not start.'}</p>
                <button ref={primary} className="btn-primary" type="button" onClick={onReload}>Reload</button>
              </>
            ) : (
              <>
                <div role="status">
                  <h2>{COPY[variant].heading}</h2>
                  <p>{COPY[variant].text}</p>
                </div>
                <button ref={primary} className="btn-primary" type="button" onClick={onUseHere}>Use here</button>
              </>
            )}
          </div>
        </div>
      </section>
    </main>
  );
}
