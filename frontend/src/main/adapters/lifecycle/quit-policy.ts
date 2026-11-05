export interface QuitPolicyDeps {
  platform: NodeJS.Platform;
  visibleWindows(): number;
  quit(): void;
}

export function createQuitPolicy(deps: QuitPolicyDeps) {
  return {
    windowClosed(): void {
      if (deps.platform !== 'darwin' && deps.visibleWindows() === 0) deps.quit();
    },
  };
}
