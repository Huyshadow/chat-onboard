import { squirrelAction, type SquirrelAction } from './adapters/app/squirrel';
import { debugSwitchesIn } from './adapters/security/debug-switches';

export type StartupOutcome = 'squirrel' | 'refused' | 'second-instance' | 'primary';

export interface StartupApp {
  readonly isPackaged: boolean;
  enableSandbox(): void;
  disableHardwareAcceleration(): void;
  requestSingleInstanceLock(): boolean;
  whenReady(): Promise<unknown>;
  quit(): void;
  exit(code: number): void;
}

export interface StartupDeps {
  app: StartupApp;
  argv: readonly string[];
  /** CHAT_GPU=off: no GPU, Chromium composites and rasterizes on the CPU (a low-end machine by hand). */
  gpuOff: boolean;
  platform: NodeJS.Platform;
  registerSchemes(): void;
  runSquirrel(action: SquirrelAction): void;
  writeStderr(text: string): void;
  listen(): void;
  bootstrap(): Promise<void>;
}

export function runPreReady(deps: StartupDeps): StartupOutcome {
  const { app } = deps;
  // Every renderer is sandboxed even if a future window forgets sandbox: true. Must run before ready.
  app.enableSandbox();
  // Only honoured before ready; it cannot be switched on a running app, so it is a launch mode, not a button.
  if (deps.gpuOff) app.disableHardwareAcceleration();

  // Chromium reads these before any JS runs, so they are refused here, before anything else happens.
  // Dev keeps them: `pnpm start` and Playwright drive stock Electron through the inspector.
  const refusedSwitches = app.isPackaged ? debugSwitchesIn(deps.argv) : [];
  const squirrel = squirrelAction(deps.argv, deps.platform);

  // Chromium freezes the scheme table at app.ready; a later registration is silently ignored.
  deps.registerSchemes();

  // Squirrel passes fixed arguments; a refused switch beside them is not from the installer.
  if (refusedSwitches.length > 0) {
    deps.writeStderr(`DeskFlow refuses to start with debugging switches: ${refusedSwitches.join(', ')}\n`);
    app.exit(1);
    return 'refused';
  }
  if (squirrel) {
    deps.runSquirrel(squirrel);
    return 'squirrel';
  }
  // The loser quits before whenReady, so a second launch never opens the log file, the stores or the
  // indexer that the first instance owns. Its argv reaches the winner as 'second-instance'.
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return 'second-instance';
  }

  deps.listen();
  app
    .whenReady()
    .then(deps.bootstrap)
    .catch((err: unknown) => {
      deps.writeStderr(`DeskFlow failed to start: ${String(err)}\n`);
      app.exit(1);
    });
  return 'primary';
}
