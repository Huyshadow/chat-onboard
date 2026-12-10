import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useThemeChoice } from '@renderer/web/theme/useThemeChoice';
import type { ThemeStore } from '@renderer/web/theme/themeStore';

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.theme;
});

const store = (initial: 'system' | 'light' | 'dark'): ThemeStore => ({ read: vi.fn(() => initial), write: vi.fn() });

describe('useThemeChoice', () => {
  it('starts from the store', () => {
    const { result } = renderHook(() => useThemeChoice(store('dark')));
    expect(result.current.theme).toBe('dark');
  });

  it('changeTheme writes the store, applies the theme and updates the choice', () => {
    const themes = store('system');
    const { result } = renderHook(() => useThemeChoice(themes));
    act(() => result.current.changeTheme('light'));
    expect(themes.write).toHaveBeenCalledWith('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(result.current.theme).toBe('light');
  });
});
