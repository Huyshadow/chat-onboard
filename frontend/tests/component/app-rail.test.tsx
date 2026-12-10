import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppRail, type AppRailProps } from '../../src/renderer/features/chat/presentation/shell/rail/AppRail';

afterEach(cleanup);

function props(over: Partial<AppRailProps> = {}): AppRailProps {
  return {
    platform: 'desktop',
    device: 'device-1',
    name: 'Alice Liddell',
    initial: 'A',
    tone: 'ok',
    statusState: 'online',
    statusText: 'Online',
    statusTestId: 'chat-status',
    pending: 0,
    unread: 0,
    signedIn: true,
    busy: false,
    onSignOut: () => undefined,
    ...over,
  };
}

const account = (name = 'Account: Alice Liddell (Desktop)') => screen.getByRole('button', { name });

describe('AppRail', () => {
  it('is the App navigation, with the account button named by the account and the platform', () => {
    render(<AppRail {...props()} />);
    const nav = screen.getByRole('navigation', { name: 'App' });
    const button = within(nav).getByRole('button', { name: 'Account: Alice Liddell (Desktop)' });
    expect(button.getAttribute('aria-haspopup')).toBe('dialog');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.querySelector('.chat-avatar')!.textContent).toBe('A');
  });

  it('names the browser platform', () => {
    render(<AppRail {...props({ platform: 'browser' })} />);
    expect(account('Account: Alice Liddell (Browser)')).toBeTruthy();
  });

  it('opens a popover with the name, the platform tag, the device and the status, and focus moves into it', () => {
    render(<AppRail {...props({ statusText: 'Online · cs-1' })} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(account());
    expect(account().getAttribute('aria-expanded')).toBe('true');
    const dialog = screen.getByRole('dialog', { name: 'Alice Liddell' });
    expect(dialog.querySelector('.platform-tag')!.getAttribute('data-platform')).toBe('desktop');
    expect(within(dialog).getByText('Desktop')).toBeTruthy();
    expect(within(dialog).getByText('device-1')).toBeTruthy();
    expect(within(dialog).getByText('Online · cs-1')).toBeTruthy();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('leaves the device out of the popover when it is not known', () => {
    const { container } = render(<AppRail {...props({ device: null })} />);
    fireEvent.click(account());
    expect(container.querySelector('.app-account-device')).toBeNull();
    expect(screen.getByRole('dialog').querySelector('.platform-tag')).not.toBeNull();
  });

  it('closes the popover on Escape and returns focus to the account button', () => {
    render(<AppRail {...props()} />);
    fireEvent.click(account());
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(account());
  });

  it('closes the popover on an outside click', () => {
    render(<AppRail {...props()} />);
    fireEvent.click(account());
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a long name and device sit in single-line truncating elements inside the popover', () => {
    const long = 'x'.repeat(200);
    render(<AppRail {...props({ name: long, device: long })} />);
    fireEvent.click(screen.getByRole('button', { name: `Account: ${long} (Desktop)` }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelector('strong.app-account-name')!.textContent).toBe(long);
    expect(dialog.querySelector('span.app-account-device')!.textContent).toBe(long);
  });

  it('shows Messages as a non-interactive indicator with the unread count', () => {
    render(<AppRail {...props({ unread: 3 })} />);
    const messages = screen.getByRole('img', { name: 'Messages, 3 unread' });
    expect(messages.tagName).not.toBe('BUTTON');
    expect(messages.querySelector('.app-rail-badge')!.textContent).toBe('3');
    expect(screen.queryByRole('button', { name: /Messages/ })).toBeNull();
  });

  it('caps the badge at 99+', () => {
    render(<AppRail {...props({ unread: 150 })} />);
    const messages = screen.getByRole('img', { name: 'Messages, 150 unread' });
    expect(messages.querySelector('.app-rail-badge')!.textContent).toBe('99+');
  });

  it('shows no badge when nothing is unread', () => {
    render(<AppRail {...props({ unread: 0 })} />);
    const messages = screen.getByRole('img', { name: 'Messages' });
    expect(messages.querySelector('.app-rail-badge')).toBeNull();
  });

  it('calls onSignOut from Sign out, which is disabled while busy', () => {
    const onSignOut = vi.fn();
    const { rerender } = render(<AppRail {...props({ onSignOut })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(onSignOut).toHaveBeenCalledOnce();
    rerender(<AppRail {...props({ onSignOut, busy: true })} />);
    expect((screen.getByRole('button', { name: 'Sign out' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps the theme menu: the gear opens it and a pick is reported', () => {
    const onThemeChange = vi.fn();
    render(<AppRail {...props({ theme: 'system', onThemeChange })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Dark' }));
    expect(onThemeChange).toHaveBeenCalledExactlyOnceWith('dark');
  });

  it('has no theme control without a theme', () => {
    render(<AppRail {...props()} />);
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull();
  });

  it('keeps the status test id, data-state, the dot and the sr-only reading on the account button', () => {
    render(<AppRail {...props({ statusState: 'offline', tone: 'warn', statusText: 'Offline', pending: 2 })} />);
    const status = screen.getByTestId('chat-status');
    expect(account().contains(status)).toBe(true);
    expect(status.getAttribute('data-state')).toBe('offline');
    expect(status.querySelector('.status-dot')!.getAttribute('data-tone')).toBe('warn');
    expect(status.querySelector('.sr-only')!.textContent).toBe('Alice Liddell Offline · 2 unsent');
    // The reading is the account button's description, so it is announced with the button.
    expect(document.getElementById(account().getAttribute('aria-describedby')!)!.textContent).toBe('Alice Liddell Offline · 2 unsent');
  });

  it('signed out: the account button without the letter and the theme control, no Messages and no Sign out', () => {
    render(<AppRail {...props({ signedIn: false, initial: null, name: 'Chat Learning', platform: 'browser', statusTestId: 'web-status', theme: 'light', onThemeChange: () => undefined })} />);
    const button = account('Account: Chat Learning (Browser)');
    expect(button.querySelector('.chat-avatar')).toBeNull();
    expect(screen.getByTestId('web-status')).toBeTruthy();
    expect(screen.queryByRole('img', { name: /^Messages/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy();
  });

  it('signed out: a placeholder avatar, and no dot while there is nothing to report', () => {
    render(<AppRail {...props({ signedIn: false, initial: null, tone: 'idle', statusState: 'off', statusText: 'Ready to connect' })} />);
    const status = screen.getByTestId('chat-status');
    expect(status.querySelector('.app-account-placeholder svg')).not.toBeNull();
    expect(status.querySelector('.status-dot')).toBeNull();
    // The words still describe the button.
    expect(status.textContent).toContain('Ready to connect');
  });

  it('signed out: the dot still shows a state worth seeing, such as the bridge being down', () => {
    render(<AppRail {...props({ signedIn: false, initial: null, tone: 'bad', statusState: 'bridge_unavailable', statusText: 'Bridge unavailable' })} />);
    expect(screen.getByTestId('chat-status').querySelector('.status-dot')!.getAttribute('data-tone')).toBe('bad');
  });
});
