export interface QuitPolicyDeps {
  platform: NodeJS.Platform;
  visibleWindows(): number;
  shutdownMigration(): Promise<void>;
  quit(): void;
  onError(err: unknown): void;
}

// Electron counts the hidden migration window, so window-all-closed never fires while one is open.
export function createQuitPolicy(deps: QuitPolicyDeps) {
  return {
    windowClosed(): void {
      if (deps.platform === 'darwin' || deps.visibleWindows() > 0) return;
      deps
        .shutdownMigration()
        .catch(deps.onError)
        .finally(deps.quit);
    },
    beforeQuit(): void {
      deps.shutdownMigration().catch(deps.onError);
    },
  };
}
