import { useState, type FormEvent } from 'react';

/** Account name and password. The caller owns the request: this form only gathers the two values and shows its outcome. */
export function LoginForm({ busy, error, notice, onSubmit }: {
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
    <form className="chat-signin" onSubmit={submit}>
      <h2>Sign in to chat</h2>
      {notice && <p className="muted" role="status">{notice}</p>}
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
    </form>
  );
}
