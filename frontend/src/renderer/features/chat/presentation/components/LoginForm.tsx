import { useState, type FormEvent } from 'react';
import { PlatformTag, type Platform } from './PlatformTag';

/** Account name and password. The caller owns the request: this form only gathers the two values and shows its outcome. */
export function LoginForm({ platform, device = null, busy, error, notice, onSubmit }: {
  platform: Platform;
  device?: string | null;
  busy: boolean;
  error: string | null;
  notice: string | null;
  onSubmit(login: string, password: string): void;
}) {
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');

  function submit(event: FormEvent) {
    event.preventDefault();
    onSubmit(login.trim(), password);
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
          <label>
            Account name
            <input value={login} onChange={(e) => setLogin(e.target.value)} autoComplete="username" placeholder="alice" maxLength={64} disabled={busy} required />
          </label>
          <label>
            Password
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" maxLength={4096} disabled={busy} required />
          </label>
          <button className="btn-primary" disabled={busy} type="submit">{busy ? 'Signing in…' : 'Sign in'}</button>
          {error && <p role="alert">{error}</p>}
          <p className="chat-login-note">Accounts are created by an administrator.</p>
        </form>
      </div>
    </div>
  );
}
