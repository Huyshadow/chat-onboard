import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyTheme, THEME_KEY, themeStore } from '../../src/renderer/web/theme/themeStore';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

describe('theme store', () => {
  it('reads back what it wrote', () => {
    themeStore.write('dark');
    expect(themeStore.read()).toBe('dark');
  });

  it('treats nothing, or a bad stored value, as system', () => {
    expect(themeStore.read()).toBe('system');
    localStorage.setItem(THEME_KEY, 'purple');
    expect(themeStore.read()).toBe('system');
  });

  it('behaves as system when localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(themeStore.read()).toBe('system');
    expect(() => themeStore.write('dark')).not.toThrow();
  });

  it('sets data-theme for light and dark and removes it for system', () => {
    applyTheme('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    applyTheme('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    applyTheme('system');
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });
});
