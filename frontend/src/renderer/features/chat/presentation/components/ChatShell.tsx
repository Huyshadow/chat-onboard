import type { ReactNode } from 'react';
import { avatarInitial, type statusTone } from '../utils/model';
import { LoadingState } from './LoadingState';
import { LoginForm } from './LoginForm';
import { PlatformTag, type Platform } from './PlatformTag';
import { ThemeMenu, type ThemeChoice } from './ThemeMenu';

type Tone = ReturnType<typeof statusTone>;

export interface ChatShellProps {
  platform: Platform;
  device: string | null;
  user: string | null;
  displayName: string | null;
  signedIn: boolean;
  /** The label while opening or restoring; null otherwise. */
  loading: string | null;
  /** Written to `data-state` on the status element. */
  statusState: string;
  tone: Tone;
  /** The screen-reader reading of the status. */
  statusText: string;
  statusTestId: 'chat-status' | 'web-status';
  pending: number;
  notice: string | null;
  error: string | null;
  busy: boolean;
  banner: { text: string; tone: Tone; action?: { label: string; onClick(): void } } | null;
  onSignIn(login: string, password: string): void;
  onSignOut(): void;
  /** The theme choice and how to change it; without them the header has no settings button. */
  theme?: ThemeChoice;
  onThemeChange?(theme: ThemeChoice): void;
  themeError?: string | null;
  /** Adds the desktop `chat-rail` class. */
  rail?: boolean;
  /** Keep the header (status, name, tag) while signed out; the avatar and Sign out button still need a signed-in account. */
  alwaysHeader?: boolean;
  children: ReactNode;
}

/** The frame both clients share: who and where (header), the login form / loading state / body, and the banner and error. */
export function ChatShell({
  platform, device, user, displayName, signedIn, loading, statusState, tone, statusText, statusTestId, pending,
  notice, error, busy, banner, onSignIn, onSignOut, theme, onThemeChange, themeError = null, rail = false, alwaysHeader = false, children,
}: ChatShellProps) {
  const showHeader = signedIn || alwaysHeader;
  const name = displayName ?? user ?? 'Chat Learning';
  return (
    <section aria-label="Chat" className={rail ? 'chat chat-rail' : 'chat'}>
      {showHeader && (
        <header className="chat-header">
          <span className="chat-account" data-testid={statusTestId} data-state={statusState} title={statusText}>
            {signedIn && (
              <span className="chat-avatar" aria-hidden="true">
                {avatarInitial(user ?? '')}
              </span>
            )}
            <span className="status-dot" data-tone={tone} aria-hidden="true" />
            {/* The dot is the sighted reading; the words are for screen readers and the banner below. */}
            <span className="sr-only">
              <strong>{name}</strong> {statusText}
              {pending > 0 && ` · ${pending} unsent`}
            </span>
          </span>
          <span className="chat-header-text">
            <span className="chat-header-line">
              <strong className="chat-header-name">{name}</strong>
              <PlatformTag platform={platform} device={device} />
            </span>
            {device !== null && <span className="chat-header-device">{device}</span>}
          </span>
          {theme !== undefined && onThemeChange && <ThemeMenu value={theme} onChange={onThemeChange} error={themeError} />}
          {signedIn && (
            <button type="button" className="chat-rail-btn chat-rail-end" aria-label="Sign out" title="Sign out" disabled={busy} onClick={onSignOut}>
              <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="M8 4H5.5A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8M12 6.5 15.5 10 12 13.5M15.5 10H8" />
              </svg>
            </button>
          )}
        </header>
      )}
      {signedIn ? (
        children
      ) : loading !== null ? (
        <LoadingState label={loading} rows={3} />
      ) : (
        <LoginForm platform={platform} device={device} busy={busy} error={error} notice={notice} onSubmit={onSignIn} />
      )}
      {signedIn && banner && (
        <div className="chat-banner" data-tone={banner.tone}>
          <span aria-hidden="true">{banner.text}</span>
          {banner.action && (
            <button type="button" className="btn-ghost" onClick={banner.action.onClick}>
              {banner.action.label}
            </button>
          )}
        </div>
      )}
      {/* Signed out with the form showing, the form hosts the error; the shell's alert covers the body and the loading state. */}
      {(signedIn || loading !== null) && error && <p role="alert">{error}</p>}
    </section>
  );
}
