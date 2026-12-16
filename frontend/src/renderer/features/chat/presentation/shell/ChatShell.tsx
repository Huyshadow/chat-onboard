import type { ReactNode } from 'react';
import { avatarInitial, type statusTone } from '../shared/model';
import { LoadingState } from './screens/LoadingState';
import { LoginForm } from './screens/LoginForm';
import { AppRail } from './rail/AppRail';
import type { Platform } from './rail/PlatformTag';
import type { ThemeChoice } from './rail/ThemeMenu';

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
  /** Unread messages across the list, for the rail's Messages indicator. */
  unread?: number;
  notice: string | null;
  error: string | null;
  busy: boolean;
  banner: { text: string; tone: Tone; action?: { label: string; onClick(): void } } | null;
  onSignIn(login: string, password: string, server?: string): void;
  /** Desktop: the Server field's current value (see LoginForm). */
  server?: string | null;
  onSignOut(): void;
  /** The theme choice and how to change it; without them the rail has no settings button. */
  theme?: ThemeChoice;
  onThemeChange?(theme: ThemeChoice): void;
  themeError?: string | null;
  /** Adds the desktop `chat-rail` class. */
  rail?: boolean;
  /** Keep the rail (account button with its status, theme) while signed out; the avatar letter, Messages and Sign out still need a signed-in account. */
  alwaysHeader?: boolean;
  children: ReactNode;
}

/** The frame both clients share: the app rail (who and where), the login form / loading state / body, and the banner and error along the bottom edge. */
export function ChatShell({
  platform, device, user, displayName, signedIn, loading, statusState, tone, statusText, statusTestId, pending, unread = 0,
  notice, error, busy, banner, onSignIn, server, onSignOut, theme, onThemeChange, themeError = null, rail = false, alwaysHeader = false, children,
}: ChatShellProps) {
  const showRail = signedIn || alwaysHeader;
  const name = displayName ?? user ?? 'Chat Learning';
  return (
    <section aria-label="Chat" className={rail ? 'chat chat-rail' : 'chat'}>
      {showRail && (
        <AppRail
          platform={platform}
          device={device}
          name={name}
          initial={signedIn ? avatarInitial(user ?? '') : null}
          tone={tone}
          statusState={statusState}
          statusText={statusText}
          statusTestId={statusTestId}
          pending={pending}
          unread={unread}
          signedIn={signedIn}
          busy={busy}
          theme={theme}
          onThemeChange={onThemeChange}
          themeError={themeError}
          onSignOut={onSignOut}
        />
      )}
      {signedIn ? (
        children
      ) : loading !== null ? (
        <LoadingState label={loading} rows={3} />
      ) : (
        <LoginForm platform={platform} device={device} {...(server !== undefined && { server })} busy={busy} error={error} notice={notice} onSubmit={onSignIn} />
      )}
      {signedIn && banner && (
        <div className="chat-banner" data-tone={banner.tone}>
          <svg className="chat-banner-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            {banner.tone === 'bad' ? (
              <path d="M12 3.5 2.5 20h19L12 3.5zM12 10v4.5M12 17.5h.01" />
            ) : (
              <path d="M2 8.5a15 15 0 0 1 20 0M5.5 12a10 10 0 0 1 13 0M9 15.5a5 5 0 0 1 6 0M12 19h.01" />
            )}
          </svg>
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
