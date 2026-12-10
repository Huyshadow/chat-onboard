import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoginForm } from '../../src/renderer/features/chat/presentation/shell/screens/LoginForm';

afterEach(cleanup);

describe('login form', () => {
  it('submits the trimmed account name and the raw password', () => {
    const onSubmit = vi.fn();
    render(<LoginForm platform="desktop" busy={false} error={null} notice={null} onSubmit={onSubmit} />);
    const name = screen.getByLabelText('Account name') as HTMLInputElement;
    const password = screen.getByLabelText('Password') as HTMLInputElement;
    expect(name.autocomplete).toBe('username');
    expect(password.type).toBe('password');
    expect(password.autocomplete).toBe('current-password');
    fireEvent.change(name, { target: { value: '  Alice ' } });
    fireEvent.change(password, { target: { value: ' pass word ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith('Alice', ' pass word ');
  });

  it('shows and hides the password with the eye button, and submits it either way', () => {
    const onSubmit = vi.fn();
    render(<LoginForm platform="browser" busy={false} error={null} notice={null} onSubmit={onSubmit} />);
    const password = screen.getByLabelText('Password') as HTMLInputElement;
    fireEvent.change(password, { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(password.type).toBe('text');
    expect(screen.getByRole('button', { name: 'Hide password' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Hide password' }));
    expect(password.type).toBe('password');
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'alice' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith('alice', 'secret');
  });

  it('is disabled and says so while busy', () => {
    render(<LoginForm platform="desktop" busy error={null} notice={null} onSubmit={() => undefined} />);
    expect((screen.getByRole('button', { name: 'Signing in…' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText('Account name') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText('Password') as HTMLInputElement).disabled).toBe(true);
  });

  it('renders the error as an alert and the notice as a status line', () => {
    render(<LoginForm platform="desktop" busy={false} error="Invalid account name or password" notice="Your session ended, please sign in again" onSubmit={() => undefined} />);
    expect(screen.getByRole('alert').textContent).toBe('Invalid account name or password');
    expect(screen.getByRole('status').textContent).toBe('Your session ended, please sign in again');
  });

  it('has no server field and no passwords-free note', () => {
    render(<LoginForm platform="desktop" busy={false} error={null} notice={null} onSubmit={() => undefined} />);
    expect(screen.queryByLabelText(/server/i)).toBeNull();
    expect(screen.queryByText(/no passwords/i)).toBeNull();
  });

  it('names the platform, the task and who makes accounts', () => {
    const { rerender } = render(<LoginForm platform="desktop" busy={false} error={null} notice={null} onSubmit={() => undefined} />);
    expect(screen.getByText('Desktop')).toBeTruthy();
    expect(screen.getByText('Use your account name and password.')).toBeTruthy();
    expect(screen.getByText('Accounts are created by an administrator.')).toBeTruthy();
    rerender(<LoginForm platform="browser" busy={false} error={null} notice={null} onSubmit={() => undefined} />);
    expect(screen.getByText('Browser')).toBeTruthy();
  });
});
