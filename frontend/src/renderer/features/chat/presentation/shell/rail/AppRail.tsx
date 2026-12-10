import { useId } from 'react';
import type { statusTone } from '../../shared/model';
import { unreadText } from '../../conversations/rail-rows';
import { usePopover } from './usePopover';
import { PlatformTag, type Platform } from './PlatformTag';
import { StressButtons } from './StressButtons';
import { ThemeMenu, type ThemeChoice } from './ThemeMenu';

type Tone = ReturnType<typeof statusTone>;

const PLATFORM: Record<Platform, string> = { desktop: 'Desktop', browser: 'Browser' };

export interface AppRailProps {
  platform: Platform;
  device: string | null;
  name: string;
  /** The avatar letter; null while signed out (the button then shows a person glyph). */
  initial: string | null;
  tone: Tone;
  /** Written to `data-state` on the status element. */
  statusState: string;
  statusText: string;
  statusTestId: 'chat-status' | 'web-status';
  pending: number;
  /** Unread messages across the list, shown on the Messages indicator. */
  unread: number;
  signedIn: boolean;
  busy: boolean;
  theme?: ThemeChoice;
  onThemeChange?(theme: ThemeChoice): void;
  themeError?: string | null;
  onSignOut(): void;
}

/** The account card takes focus itself: it holds no control. */
const card = (popover: HTMLElement) => popover;

/** The app's rail: the account (a button with a card of who and where), Messages with the unread count, the stress-test
 * buttons (bench builds only), the theme menu and Sign out. A 64px strip on the left; below 760px the CSS turns it into the list pane's top app bar. */
export function AppRail({
  platform, device, name, initial, tone, statusState, statusText, statusTestId, pending, unread, signedIn, busy,
  theme, onThemeChange, themeError = null, onSignOut,
}: AppRailProps) {
  const { open, toggle, button, popover, rootProps } = usePopover(card);
  const readingId = useId();
  const nameId = useId();

  return (
    <nav aria-label="App" className="app-rail">
      <div className="app-account" {...rootProps}>
        <button
          ref={button}
          type="button"
          className="app-account-btn"
          aria-label={`Account: ${name} (${PLATFORM[platform]})`}
          aria-describedby={readingId}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={toggle}
        >
          <span className="app-account-status" data-testid={statusTestId} data-state={statusState} title={statusText}>
            {initial !== null ? (
              <span className="chat-avatar" aria-hidden="true">
                {initial}
              </span>
            ) : (
              // Like Zalo PC's default avatar: the same circle a signed-in letter sits in, with a silhouette the circle cuts off.
              <span className="app-account-placeholder" aria-hidden="true">
                <svg viewBox="0 0 40 40" fill="currentColor">
                  <circle cx="20" cy="15.5" r="7" />
                  <path d="M5 40c0-8.3 6.7-14 15-14s15 5.7 15 14z" />
                </svg>
              </span>
            )}
            {/* Signed out and off says nothing a dot could add; a state worth seeing (connecting, bridge down) still shows. */}
            {(signedIn || tone !== 'idle') && <span className="status-dot" data-tone={tone} aria-hidden="true" />}
            {/* The dot is the sighted reading; the words are the button's description and the banner below. */}
            <span id={readingId} className="sr-only">
              <strong>{name}</strong> {statusText}
              {pending > 0 && ` · ${pending} unsent`}
            </span>
          </span>
        </button>
        {open && (
          <div ref={popover} role="dialog" aria-labelledby={nameId} tabIndex={-1} className="app-account-card">
            <div className="app-account-head">
              {/* The letter is a chat avatar only once there is an account; signed out it is the plain person glyph. */}
              <span className={initial !== null ? 'chat-avatar app-account-avatar' : 'app-account-avatar'} aria-hidden="true">
                {initial ?? (
                  <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                    <circle cx="12" cy="8.5" r="3.5" />
                    <path d="M5 19.5a7 7 0 0 1 14 0" />
                  </svg>
                )}
              </span>
              <span className="app-account-text">
                <strong id={nameId} className="app-account-name">{name}</strong>
                <PlatformTag platform={platform} device={device} />
              </span>
            </div>
            <div className="app-account-body">
              <span className="app-account-state">
                <span className="status-dot" data-tone={tone} aria-hidden="true" />
                {statusText}
                {pending > 0 && ` · ${pending} unsent`}
              </span>
              {device !== null && <span className="app-account-device" title={device}>{device}</span>}
            </div>
          </div>
        )}
      </div>
      {signedIn && (
        // Not a control: the rail has one destination, so Messages only says where you are and how much is unread.
        <span className="app-rail-messages" role="img" aria-label={unread > 0 ? `Messages, ${unread} unread` : 'Messages'}>
          <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
            <path d="M4 6.5A3.5 3.5 0 0 1 7.5 3h9A3.5 3.5 0 0 1 20 6.5v7a3.5 3.5 0 0 1-3.5 3.5H11l-4.4 3.6c-.6.5-1.6.1-1.6-.8V17A3.5 3.5 0 0 1 4 13.5z" />
          </svg>
          <span className="app-rail-title" aria-hidden="true">Messages</span>
          {unread > 0 && (
            <span className="app-rail-badge" aria-hidden="true">
              {unreadText(unread)}
            </span>
          )}
        </span>
      )}
      <span className="app-rail-gap" />
      <StressButtons />
      {theme !== undefined && onThemeChange && <ThemeMenu value={theme} onChange={onThemeChange} error={themeError} />}
      {signedIn && (
        <button type="button" className="chat-rail-btn app-rail-signout" aria-label="Sign out" title="Sign out" disabled={busy} onClick={onSignOut}>
          <svg aria-hidden="true" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
          </svg>
        </button>
      )}
    </nav>
  );
}
