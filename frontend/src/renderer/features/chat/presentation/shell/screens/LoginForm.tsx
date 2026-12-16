import { useId, useState, type FormEvent } from 'react';
import { PlatformTag, type Platform } from '../rail/PlatformTag';

/** Account name and password, and on the desktop the server. The caller owns the request: this form only gathers the
 * values and shows its outcome. */
export function LoginForm({ platform, device = null, server, busy, error, notice, onSubmit }: {
  platform: Platform;
  device?: string | null;
  /** Desktop: the remote server the app uses (null: this Mac's), shown as an editable Server field; undefined hides it. */
  server?: string | null;
  busy: boolean;
  error: string | null;
  notice: string | null;
  onSubmit(login: string, password: string, server?: string): void;
}) {
  const [login, setLogin] = useState('');
  const [serverText, setServerText] = useState(server ?? '');
  const [password, setPassword] = useState('');
  const [revealed, setRevealed] = useState(false);
  const passwordId = useId();

  function submit(event: FormEvent) {
    event.preventDefault();
    if (server === undefined) onSubmit(login.trim(), password);
    else onSubmit(login.trim(), password, serverText.trim());
  }

  return (
    <div className="chat-login">
      <aside className="chat-login-hero" aria-hidden="true">
        <div className="chat-login-brand">
          <span>
            <svg viewBox="0 0 20 20" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round">
              <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h7A2.5 2.5 0 0 1 16 5.5v5a2.5 2.5 0 0 1-2.5 2.5H9l-3.5 3v-3A2.5 2.5 0 0 1 4 10.5z" />
            </svg>
          </span>
          Chat
        </div>
        <div className="chat-login-bubbles">
          <p>Are we still on for tonight?</p>
          <p data-mine="">Yes! Booked the table for 7.</p>
          <p>See you at 6!</p>
        </div>
        <p className="chat-login-tagline">Your conversations, in one place.</p>
      </aside>
      <div className="chat-login-form">
        <form className="chat-signin" onSubmit={submit}>
          <PlatformTag platform={platform} device={device} />
          <div className="chat-login-intro">
            <h2>Sign in to chat</h2>
            <p>Use your account name and password.</p>
          </div>
          {notice && <p role="status">{notice}</p>}
          {server !== undefined && (
            <label>
              Server
              <input value={serverText} onChange={(e) => setServerText(e.target.value)} placeholder="This Mac (or https://…trycloudflare.com)" maxLength={256} disabled={busy} spellCheck={false} autoCapitalize="off" />
            </label>
          )}
          <label>
            Account name
            <input value={login} onChange={(e) => setLogin(e.target.value)} autoComplete="username" placeholder="alice" maxLength={64} disabled={busy} required />
          </label>
          {/* The eye sits outside the label, so "Password" names the field alone; the eye only flips what it shows. */}
          <div className="chat-field">
            <label htmlFor={passwordId}>Password</label>
            <span className="chat-password">
              <input id={passwordId} type={revealed ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" maxLength={4096} disabled={busy} required />
              <button type="button" className="chat-password-eye" aria-label={revealed ? 'Hide password' : 'Show password'} aria-pressed={revealed} title={revealed ? 'Hide password' : 'Show password'} disabled={busy} onClick={() => setRevealed((r) => !r)}>
                <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
                  <circle cx="12" cy="12" r="3" />
                  {revealed && <path d="M4 4l16 16" />}
                </svg>
              </button>
            </span>
          </div>
          <button className="btn-primary" disabled={busy} type="submit">{busy ? 'Signing in…' : 'Sign in'}</button>
          {error && <p role="alert">{error}</p>}
          <p className="chat-login-note">Accounts are created by an administrator.</p>
        </form>
      </div>
    </div>
  );
}
