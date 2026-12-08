import { createReadyReporter, type ReadyMarks, type ReadyReporter } from './ready-reporter';

/** The window's ready reporter; the page entry says where the marks go (the preload bridge on the desktop). */
export function createPageReadyReporter(send: (marks: ReadyMarks) => Promise<unknown>): ReadyReporter {
  return createReadyReporter({
    now: () => performance.now(),
    // rAF runs just before the paint; the timeout lands just after it. rAF is paused while the window is
    // hidden or occluded, so a fallback stops a backgrounded launch from never reporting at all.
    nextPaint: () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => setTimeout(resolve, 0));
        setTimeout(resolve, 100);
      }),
    send,
    // Named marks show up on the Timings track of DevTools' Performance panel.
    mark: (name) => performance.mark(name),
  });
}
