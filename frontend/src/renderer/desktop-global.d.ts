// The preload bridge on `window`. Only the page entry (main.tsx) reads it, once, and passes pieces of it down as ports.
import type { DesktopApi } from '@shared/desktop-api';

declare global {
  interface Window {
    readonly desktop: DesktopApi;
  }
}
