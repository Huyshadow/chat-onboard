import { desktop } from './desktop';
import { createReadyReporter } from './ready-reporter';

export const readyReporter = createReadyReporter({
  now: () => performance.now(),
  // rAF runs just before the paint; the timeout lands just after it. rAF is paused while the window is
  // hidden or occluded, so a fallback stops a backgrounded launch from never reporting at all.
  nextPaint: () =>
    new Promise((resolve) => {
      requestAnimationFrame(() => setTimeout(resolve, 0));
      setTimeout(resolve, 100);
    }),
  send: (marks) => desktop.perf.rendererReady(marks),
  // Named marks show up on the Timings track of DevTools' Performance panel.
  mark: (name) => performance.mark(name),
});
