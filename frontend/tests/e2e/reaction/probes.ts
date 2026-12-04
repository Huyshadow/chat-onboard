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

// OKR_DEMO=1 only (scripts/okr/demo.sh): a box in the corner of the page with the probe's own numbers, once a second: the frames of
// the last 1 s window (what fpsWindows counts) and the long tasks of that second. It reads window.__kr1 and adds nothing to it.
// It does not take clicks and has no test id or role, so no spec finds it; one small DOM write a second is its whole cost.
function hudInit(): void {
  try {
    const show = () => {
      const box = document.createElement('div');
      box.setAttribute('aria-hidden', 'true');
      box.dataset.okrHud = '';
      box.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;pointer-events:none;padding:6px 10px;border-radius:8px;'
        + 'font:600 13px/16px ui-monospace,Menlo,monospace;color:#fff;background:rgba(13,13,13,.78)';
      document.body.appendChild(box);
      setInterval(() => {
        const k = window.__kr1;
        if (!k) return;
        const now = performance.now();
        let fps = 0;
        for (let i = k.frames.length - 1; i >= 0 && (k.frames[i] as number) > now - 1000; i -= 1) fps += 1;
        const lt = k.longTasks.filter((t) => t.start > now - 1000 && t.duration > 50).length;
        box.textContent = `${fps} fps · ${lt} long task${lt === 1 ? '' : 's'}`;
        box.style.background = fps >= 50 && lt === 0 ? 'rgba(28,120,64,.85)' : 'rgba(173,0,0,.85)';
      }, 1000);
    };
    if (document.body) show(); else document.addEventListener('DOMContentLoaded', show, { once: true });
  } catch {
    // The box must never break the page under test.
  }
}

export async function installProbes(context: BrowserContext): Promise<void> {
  await context.addInitScript(probeInit);
  if (process.env.OKR_DEMO === '1') await context.addInitScript(hudInit);
}

export async function readProbes(page: Page): Promise<Probes> {
  const data = await page.evaluate(() => {
    const k = window.__kr1;
    return { frames: k ? [...k.frames] : [], longTasks: k ? k.longTasks.map((t) => ({ ...t })) : [], longTaskSupported: k?.longTaskSupported ?? false };
  });
  return data;
}
