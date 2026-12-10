import type { ThemeChoice } from '../../features/chat/presentation/shell/rail/ThemeMenu';

export const THEME_KEY = 'deskflow.theme';

const isChoice = (value: unknown): value is ThemeChoice => value === 'system' || value === 'light' || value === 'dark';

export interface ThemeStore {
  read(): ThemeChoice;
  write(theme: ThemeChoice): void;
}

/** The browser's stored theme choice. localStorage can be blocked or throw, so every access is guarded: on failure
 * the choice is "system" and a pick lasts for this page load only. A bad stored value also reads as "system". */
export const themeStore: ThemeStore = {
  read() {
    try {
      const stored = localStorage.getItem(THEME_KEY);
      return isChoice(stored) ? stored : 'system';
    } catch {
      return 'system';
    }
  },
  write(theme) {
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      // Not stored: the choice still applies until the page is closed.
    }
  },
};

/** Light and dark set data-theme on <html>; system removes it so prefers-color-scheme stays in charge. */
export function applyTheme(theme: ThemeChoice, root: HTMLElement = document.documentElement): void {
  if (theme === 'system') delete root.dataset.theme;
  else root.dataset.theme = theme;
}
