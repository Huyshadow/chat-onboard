import path from 'node:path';
import type { WebPreferences } from 'electron';

export function secureWebPreferences(preloadPath: string, opts: { packaged: boolean }): WebPreferences {
  if (!path.isAbsolute(preloadPath)) throw new Error(`preload path must be absolute: ${preloadPath}`);
  return {
    preload: preloadPath,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    navigateOnDragDrop: false,
    // The menu hides it when packaged, but the keyboard shortcut and devtools:// would still open it.
    devTools: !opts.packaged,
  };
}
