import type { Logger } from '../../../platform/logger';

export interface RendererMarks {
  firstRenderMs: number;
  interactiveMs: number;
}

export interface StartupClock {
  appReady(atMs?: number): void;
  windowCreated(windowId: number): void;
  windowShown(windowId: number): void;
  /** False when the window is unknown or already reported: a page can call this as often as it likes. */
  rendererReady(windowId: number, marks: RendererMarks): boolean;
  windowClosed(windowId: number): void;
}

type WindowTimes = {
  createdAt: number;
  cold: boolean;
  shownAt: number | null;
  interactiveAt: number | null;
  marks: RendererMarks | null;
};

const round = (ms: number) => Math.round(ms * 10) / 10;

/** `now` is milliseconds since process start (performance.now() in main). */
export function createStartupClock(deps: { now(): number; log: Logger }): StartupClock {
  const windows = new Map<number, WindowTimes>();
  let appReadyAt: number | null = null;
  let firstWindowSeen = false;

  function report(windowId: number, w: WindowTimes) {
    if (w.shownAt === null || w.interactiveAt === null || w.marks === null) return;
    deps.log.info('perf.window', {
      windowId,
      cold: w.cold,
      shownMs: round(w.shownAt - w.createdAt),
      interactiveMs: round(w.interactiveAt - w.createdAt),
    });
    if (!w.cold) return;
    deps.log.info('perf.startup', {
      appReadyMs: appReadyAt === null ? null : round(appReadyAt),
      firstWindowMs: round(w.shownAt),
      interactiveMs: round(w.interactiveAt),
      firstRenderMs: round(w.marks.firstRenderMs),
      rendererInteractiveMs: round(w.marks.interactiveMs),
    });
  }

  return {
    appReady(atMs) {
      appReadyAt ??= atMs ?? deps.now();
    },

    windowCreated(windowId) {
      windows.set(windowId, { createdAt: deps.now(), cold: !firstWindowSeen, shownAt: null, interactiveAt: null, marks: null });
      firstWindowSeen = true;
    },

    windowShown(windowId) {
      const w = windows.get(windowId);
      if (!w || w.shownAt !== null) return;
      w.shownAt = deps.now();
      report(windowId, w);
    },

    rendererReady(windowId, marks) {
      const w = windows.get(windowId);
      if (!w || w.marks !== null) return false;
      w.interactiveAt = deps.now();
      w.marks = marks;
      report(windowId, w);
      return true;
    },

    windowClosed(windowId) {
      windows.delete(windowId);
    },
  };
}
