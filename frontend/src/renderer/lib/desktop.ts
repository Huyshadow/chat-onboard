import type { DesktopApi } from '../../shared/desktop-api';

declare global {
  interface Window {
    readonly desktop: DesktopApi;
  }
}

export const desktop: DesktopApi = window.desktop;
