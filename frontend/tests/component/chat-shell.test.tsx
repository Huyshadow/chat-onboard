import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatShell, type ChatShellProps } from '../../src/renderer/features/chat/presentation/components/ChatShell';

afterEach(cleanup);

/** The account popover holds the name, the platform tag and the device: open it from the rail's account button. */
function openAccount(): HTMLElement {
  fireEvent.click(screen.getByRole('button', { name: /^Account: / }));
  return screen.getByRole('dialog');
}

function props(over: Partial<ChatShellProps> = {}): ChatShellProps {
  return {
    platform: 'desktop',
    device: 'device-1',
    user: 'alice',
    displayName: 'Alice Liddell',
    signedIn: true,
    loading: null,
    statusState: 'online',
    tone: 'ok',
    statusText: 'Online',
    statusTestId: 'chat-status',
    pending: 0,
    notice: null,
    error: null,
    busy: false,
    banner: null,
    onSignIn: () => undefined,
    onSignOut: () => undefined,
    children: <p>body</p>,
    ...over,
  };
}

describe('ChatShell', () => {
  it('shows the tag, name and device', () => {
    render(<ChatShell {...props()} />);
    const rail = screen.getByRole('navigation', { name: 'App' });
    expect(within(rail).getByRole('button', { name: 'Account: Alice Liddell (Desktop)' })).toBeTruthy();
    const account = openAccount();
    expect(rail.contains(account)).toBe(true);
    expect(account.querySelector('.platform-tag')!.textContent).toBe('Desktop');
    expect(account.querySelector('.app-account-name')!.textContent).toBe('Alice Liddell');
    expect(account.querySelector('.app-account-device')!.textContent).toBe('device-1');
    expect(screen.getByText('body')).toBeTruthy();
  });

  it('leaves the device line out when the device is null', () => {
    const { container } = render(<ChatShell {...props({ device: null })} />);
    openAccount();
    expect(container.querySelector('.app-account-device')).toBeNull();
    expect(container.querySelector('.platform-tag')).not.toBeNull();
  });

  it('shows the unread count on the rail, none by default', () => {
    const { rerender } = render(<ChatShell {...props()} />);
    expect(screen.getByRole('img', { name: 'Messages' })).toBeTruthy();
    rerender(<ChatShell {...props({ unread: 4 })} />);
    expect(screen.getByRole('img', { name: 'Messages, 4 unread' }).textContent).toContain('4');
  });

  it('renders the login form when signed out, with the notice', () => {
    const onSignIn = vi.fn();
    const { container } = render(<ChatShell {...props({ signedIn: false, user: null, displayName: null, notice: 'Signed out', onSignIn })} />);
    expect(screen.queryByText('body')).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'App' })).toBeNull();
    expect(container.querySelector('.app-rail')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('Signed out');
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'bob' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(onSignIn).toHaveBeenCalledExactlyOnceWith('bob', 'pw');
  });

  it('shows the header with the status while signed out when alwaysHeader is set', () => {
    const { container } = render(
      <ChatShell {...props({ signedIn: false, user: null, displayName: null, alwaysHeader: true, statusTestId: 'web-status', platform: 'browser', device: null })} />,
    );
    expect(screen.getByTestId('web-status').getAttribute('data-state')).toBe('online');
    expect(screen.getByRole('button', { name: 'Account: Chat Learning (Browser)' })).toBeTruthy();
    openAccount();
    expect(container.querySelector('.app-account-name')!.textContent).toBe('Chat Learning');
    expect(container.querySelector('.platform-tag')!.textContent).toBe('Browser');
    expect(container.querySelector('.chat-avatar')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
    expect(screen.queryByRole('img', { name: /^Messages/ })).toBeNull();
    expect(screen.getByLabelText('Account name')).toBeTruthy();
  });

  it('with alwaysHeader and signed out, the error is inside the login form and there is no second alert', () => {
    const { container } = render(
      <ChatShell {...props({ signedIn: false, user: null, displayName: null, alwaysHeader: true, statusTestId: 'web-status', error: 'Bridge unavailable' })} />,
    );
    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.textContent).toBe('Bridge unavailable');
    expect(container.querySelector('.chat-signin')!.contains(alerts[0]!)).toBe(true);
  });

  it('without alwaysHeader and signed out, the error goes to the login form and there is no second alert', () => {
    const { container } = render(<ChatShell {...props({ signedIn: false, error: 'Invalid account name or password' })} />);
    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(container.querySelector('.chat-login')!.contains(alerts[0]!)).toBe(true);
  });

  it('while loading with alwaysHeader, there is no form, so the shell renders the error as the only alert after the body', () => {
    const { container } = render(
      <ChatShell {...props({ signedIn: false, user: null, displayName: null, alwaysHeader: true, loading: 'Restoring your session…', statusTestId: 'web-status', error: 'Bridge unavailable' })} />,
    );
    expect(container.querySelector('.chat-login')).toBeNull();
    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.textContent).toBe('Bridge unavailable');
    expect(alerts[0]!.parentElement).toBe(container.querySelector('section.chat'));
  });

  it('renders the loading label while loading', () => {
    render(<ChatShell {...props({ signedIn: false, loading: 'Opening chat…' })} />);
    expect(screen.getByText('Opening chat…')).toBeTruthy();
    expect(screen.queryByLabelText('Account name')).toBeNull();
  });

  it('renders the error as an alert', () => {
    render(<ChatShell {...props({ error: 'Something broke' })} />);
    expect(screen.getByRole('alert').textContent).toBe('Something broke');
  });

  it('renders the banner and its action, calling onClick', () => {
    const onClick = vi.fn();
    const { container } = render(<ChatShell {...props({ banner: { text: 'Offline', tone: 'bad', action: { label: 'Try again', onClick } } })} />);
    const banner = container.querySelector('.chat-banner')!;
    expect(banner.getAttribute('data-tone')).toBe('bad');
    expect(banner.textContent).toContain('Offline');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('calls onSignOut from the Sign out button', () => {
    const onSignOut = vi.fn();
    render(<ChatShell {...props({ onSignOut })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(onSignOut).toHaveBeenCalledOnce();
  });

  it('keeps the status test id, data-state and the sr-only reading', () => {
    render(<ChatShell {...props({ statusState: 'offline', tone: 'warn', statusText: 'Offline', pending: 2 })} />);
    const status = screen.getByTestId('chat-status');
    expect(status.getAttribute('data-state')).toBe('offline');
    expect(status.getAttribute('title')).toBe('Offline');
    expect(status.querySelector('.status-dot')!.getAttribute('data-tone')).toBe('warn');
    expect(status.querySelector('.sr-only')!.textContent).toBe('Alice Liddell Offline · 2 unsent');
    expect(status.querySelector('.sr-only strong')!.textContent).toBe('Alice Liddell');
  });

  it('a long display name and device sit in single-line truncating elements inside the account popover', () => {
    const long = 'x'.repeat(200);
    const { container } = render(<ChatShell {...props({ displayName: long, device: long })} />);
    const account = openAccount();
    expect(container.querySelector('.app-account-name')!.textContent).toBe(long);
    expect(container.querySelector('.app-account-device')!.textContent).toBe(long);
    // The ellipsis CSS keys on these classes (and the head's text column and the body are the shrinkable parents).
    expect(account.querySelector('.app-account-head > .app-account-text > strong.app-account-name')).not.toBeNull();
    expect(account.querySelector('.app-account-body > span.app-account-device')).not.toBeNull();
  });

  it('puts the banner at the bottom edge with a warning icon, after the body', () => {
    const { container } = render(<ChatShell {...props({ banner: { text: 'Reconnecting…', tone: 'warn' } })} />);
    const banner = container.querySelector('.chat-banner')!;
    expect(banner.querySelector('svg.chat-banner-icon')!.getAttribute('aria-hidden')).toBe('true');
    expect(banner.previousElementSibling!.textContent).toBe('body');
  });

  it('adds the rail class only when asked', () => {
    const { container, rerender } = render(<ChatShell {...props()} />);
    expect(container.querySelector('section.chat')!.classList.contains('chat-rail')).toBe(false);
    rerender(<ChatShell {...props({ rail: true })} />);
    expect(container.querySelector('section.chat')!.classList.contains('chat-rail')).toBe(true);
  });
});
