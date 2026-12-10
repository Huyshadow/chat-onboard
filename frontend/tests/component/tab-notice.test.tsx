import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TabNotice } from '../../src/renderer/web/tab/TabNotice';
import { THEME_KEY } from '../../src/renderer/web/theme/themeStore';

afterEach(() => {
  cleanup();
  localStorage.removeItem(THEME_KEY);
  delete document.documentElement.dataset.theme;
});

const noop = () => undefined;

describe('TabNotice', () => {
  it('elsewhere: says the chat is open in another tab', () => {
    render(<TabNotice variant="elsewhere" onUseHere={noop} onReload={noop} />);
    expect(screen.getByRole('heading', { level: 2, name: 'Chat is open in another tab' })).toBeTruthy();
    expect(screen.getByText('Only one tab can run the chat at a time.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use here' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('displaced: says the chat moved and what Use here does', () => {
    render(<TabNotice variant="displaced" onUseHere={noop} onReload={noop} />);
    expect(screen.getByRole('heading', { level: 2, name: 'Chat moved to another tab' })).toBeTruthy();
    expect(screen.getByText('Using it here moves the chat back and puts the other tab on hold.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use here' })).toBeTruthy();
  });

  it('announces the status politely', () => {
    render(<TabNotice variant="elsewhere" onUseHere={noop} onReload={noop} />);
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('Chat is open in another tab');
  });

  it('the Use here button takes focus on appear', () => {
    render(<TabNotice variant="elsewhere" onUseHere={noop} onReload={noop} />);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Use here' }));
  });

  it('Use here calls onUseHere', () => {
    const onUseHere = vi.fn();
    render(<TabNotice variant="displaced" onUseHere={onUseHere} onReload={noop} />);
    fireEvent.click(screen.getByRole('button', { name: 'Use here' }));
    expect(onUseHere).toHaveBeenCalledTimes(1);
  });

  it('error variant has role alert and Reload calls onReload', () => {
    const onReload = vi.fn();
    render(<TabNotice variant="error" message="Could not read the bridge config." onUseHere={noop} onReload={onReload} />);
    expect(screen.getByRole('alert').textContent).toContain('Could not read the bridge config.');
    expect(screen.queryByRole('button', { name: 'Use here' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reload' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('error variant falls back to a generic message', () => {
    render(<TabNotice variant="error" onUseHere={noop} onReload={noop} />);
    expect(screen.getByRole('alert').textContent).toMatch(/chat/i);
  });

  it('sits in the shell frame: the Browser tag is in the header', () => {
    const { container } = render(<TabNotice variant="elsewhere" onUseHere={noop} onReload={noop} />);
    expect(container.querySelector('.tab-notice-bar .platform-tag')!.textContent).toBe('Browser');
  });

  it('the theme menu is present and a pick is applied and remembered', () => {
    render(<TabNotice variant="elsewhere" onUseHere={noop} onReload={noop} />);
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Dark' }));
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(localStorage.getItem(THEME_KEY)).toBe('dark');
  });

  it('shows the stored theme choice as selected', () => {
    localStorage.setItem(THEME_KEY, 'light');
    render(<TabNotice variant="elsewhere" onUseHere={noop} onReload={noop} />);
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect((screen.getByRole('radio', { name: 'Light' }) as HTMLInputElement).checked).toBe(true);
  });
});
