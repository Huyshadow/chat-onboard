import { useState } from 'react';
import type { ThemeChoice } from '../../features/chat/presentation/shell/rail/ThemeMenu';
import { applyTheme, type ThemeStore } from './themeStore';

/** The browser's theme choice: read from the store once, and a change is stored, applied to the page and shown. */
export function useThemeChoice(themes: ThemeStore): { theme: ThemeChoice; changeTheme(next: ThemeChoice): void } {
  const [theme, setTheme] = useState<ThemeChoice>(() => themes.read());
  function changeTheme(next: ThemeChoice) {
    themes.write(next);
    applyTheme(next);
    setTheme(next);
  }
  return { theme, changeTheme };
}
