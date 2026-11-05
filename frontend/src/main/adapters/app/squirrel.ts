// Squirrel.Windows launches the app with one of these as argv[1] around an install, and kills it if it
// does not exit within ~15 s. The app must do its shortcut work and quit, opening no window, taking no
// single-instance lock and touching none of its stores: the user is not running DeskFlow yet.
export type SquirrelAction = 'install' | 'update' | 'uninstall' | 'obsolete';

const ACTIONS: Record<string, SquirrelAction> = {
  '--squirrel-install': 'install',
  '--squirrel-updated': 'update',
  '--squirrel-uninstall': 'uninstall',
  '--squirrel-obsolete': 'obsolete',
};

export function squirrelAction(argv: readonly string[], platform: NodeJS.Platform): SquirrelAction | null {
  if (platform !== 'win32') return null;
  const flag = argv[1];
  return flag !== undefined && Object.hasOwn(ACTIONS, flag) ? ACTIONS[flag]! : null;
}

/** Arguments for Squirrel's Update.exe; null when there is nothing to do but quit (an old version being replaced). */
export function updateExeArgs(action: SquirrelAction, exeName: string): string[] | null {
  switch (action) {
    case 'install':
    case 'update':
      return ['--createShortcut', exeName];
    case 'uninstall':
      return ['--removeShortcut', exeName];
    case 'obsolete':
      return null;
  }
}
