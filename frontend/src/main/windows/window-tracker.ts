export interface TrackedWindow {
  readonly webContents: { readonly id: number };
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  once(event: 'closed', listener: () => void): unknown;
}

export interface WindowTrackerDeps<W> {
  allWindows(): readonly W[];
  focusedWindow(): W | null;
  /** Windows that exist but are not the user's (the hidden migration window): never current, never shown. */
  isHidden?(win: W): boolean;
}

export interface WindowTracker<W> {
  /** The webContents of windows this app opened: the IPC sender check and every broadcast go by it. */
  readonly trusted: ReadonlySet<number>;
  adopt(win: W): void;
  /** The window the user is looking at, else the main window; undefined when none is open. */
  current(): W | undefined;
  openWith(open: () => W): void;
  /** Brings the main window forward, opening one if none is left; does nothing until openWith has run. */
  show(): void;
}

export function createWindowTracker<W extends TrackedWindow>(deps: WindowTrackerDeps<W>): WindowTracker<W> {
  const trusted = new Set<number>();
  let open: (() => W) | null = null;
  const isHidden = deps.isHidden ?? (() => false);
  const visible = () => deps.allWindows().filter((w) => !isHidden(w));
  const focused = () => {
    const win = deps.focusedWindow();
    return win && !isHidden(win) ? win : null;
  };
  return {
    trusted,
    adopt(win) {
      const id = win.webContents.id;
      trusted.add(id);
      win.once('closed', () => trusted.delete(id));
    },
    // With nothing focused (macOS, all windows closed or app in the background) fall back to the main window.
    current: () => focused() ?? visible()[0],
    openWith(next) {
      open = next;
    },
    show() {
      if (!open) return;
      const win = visible()[0] ?? open();
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    },
  };
}
