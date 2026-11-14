import type { ThemeSource } from '@shared/ipc/channels/settings';

// Must match --background in the renderer's theme.css (tests/unit/theme-window-background.test.ts pins it); this is what shows before the page paints.
export const WINDOW_BACKGROUND = { light: '#ebedef', dark: '#000000' } as const;

export interface NativeThemeLike {
  themeSource: ThemeSource;
  readonly shouldUseDarkColors: boolean;
  on(event: 'updated', listener: () => void): unknown;
}

export interface BackgroundTarget {
  isDestroyed(): boolean;
  setBackgroundColor(color: string): void;
}

export function windowBackground(nativeTheme: Pick<NativeThemeLike, 'shouldUseDarkColors'>): string {
  return nativeTheme.shouldUseDarkColors ? WINDOW_BACKGROUND.dark : WINDOW_BACKGROUND.light;
}

/** Setting themeSource also flips prefers-color-scheme in every renderer, so CSS needs no second signal. */
export function applyThemeSource(nativeTheme: NativeThemeLike, theme: ThemeSource): void {
  if (nativeTheme.themeSource !== theme) nativeTheme.themeSource = theme;
}

/** 'updated' fires for our own themeSource changes and for the OS switching appearance under 'system'. */
export function syncWindowBackgrounds(nativeTheme: NativeThemeLike, windows: () => Iterable<BackgroundTarget>): void {
  nativeTheme.on('updated', () => {
    const color = windowBackground(nativeTheme);
    for (const win of windows()) if (!win.isDestroyed()) win.setBackgroundColor(color);
  });
}
