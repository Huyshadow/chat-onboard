import type { BrowserContext, Page } from '@playwright/test';

export interface Probes {
  frames: number[];
  longTasks: { start: number; duration: number }[];
  // True only when the long-task observer was actually registered; a zero count means nothing otherwise.
  longTaskSupported: boolean;
}

declare global {
  interface Window { __kr1?: Probes }
}

// Collects rAF timestamps (performance.now() based) and long tasks. Safe on any page: never throws.
function probeInit(): void {
  try {
    const kr1: Probes = { frames: [], longTasks: [], longTaskSupported: false };
    window.__kr1 = kr1;
    const tick = (t: number) => {
      kr1.frames.push(t);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) kr1.longTasks.push({ start: e.startTime, duration: e.duration });
      }).observe({ type: 'longtask', buffered: true });
      kr1.longTaskSupported = true;
    }
  } catch {
    // Probing must never break the page under test.
  }
}

export async function installProbes(context: BrowserContext): Promise<void> {
  await context.addInitScript(probeInit);
}

export async function readProbes(page: Page): Promise<Probes> {
  const data = await page.evaluate(() => {
    const k = window.__kr1;
    return { frames: k ? [...k.frames] : [], longTasks: k ? k.longTasks.map((t) => ({ ...t })) : [], longTaskSupported: k?.longTaskSupported ?? false };
  });
  return data;
}
