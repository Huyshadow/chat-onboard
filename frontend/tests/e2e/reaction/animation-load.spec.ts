import fs from 'node:fs';
import path from 'node:path';
import { chromium, expect, test, type Browser, type ElectronApplication, type Page } from '@playwright/test';
import { recordCheck } from '../../helpers/reaction/report';
import { fpsWindows } from '../../helpers/reaction/stats';
import { launchApp } from '../helpers';
import { installProbes, readProbes } from './probes';
import { startTarget, type Target } from './target';

// Spec 5.7 (docs/superpowers/specs/2026-11-25-reaction-lottie-worker-design.md): 40 small `center` loops + 1 long
// press (effect + activate, one group, 240 px) at once for 5 s. The page seam is
// src/renderer/features/chat/presentation/reactions/load-bench.ts, loaded only when __REACTION_LOAD_E2E__ is set.

// The renderer this run checks: REACTION_RENDERER (the startup config the web server and the app read; default thorvg-worker).
// One kind per run, as the app takes its renderer at startup. A kind that is not registered in ReactionRendererFactory is
// skipped. The renderer benchmark (renderer-bench.spec.ts) measures every kind in the real chat; this gate stays as it was.
const KINDS = [process.env.REACTION_RENDERER || 'thorvg-worker'] as const;
const SMALL = 40;
const SECONDS = 5;
const SMALL_PX = 20;
const BIG_PX = 240;
const LONG_TASK_MS = 50;
const PAGE_FPS_MIN = 55;
const PLAY_FPS_MIN = 50;
const NO_ASSETS = 'no reaction assets: run pnpm assets:reactions';

// The shape of window.__reactionLoad (load-bench.ts); the e2e tsconfig does not compile renderer sources.
interface PlayResult { outcome: 'ended' | 'stopped' | 'failed'; frames: number; ms: number }
interface LoadRun {
  kind: string;
  start: number;
  end: number;
  plays: { label: string; size: 'small' | 'big'; result: PlayResult | null }[];
  stats: { small: number; big: number; refused: number; failed: number };
  logs: string[];
}
interface ReactionLoadBench {
  readonly assets: boolean;
  rendererKind(): string;
  run(opts: { small: number; seconds: number; smallPx: number; bigPx: number }): Promise<LoadRun>;
}
declare global {
  interface Window {
    __REACTION_LOAD_E2E__?: boolean;
    __reactionLoad?: ReactionLoadBench;
  }
}

const playFps = (r: PlayResult | null): number => (r && r.ms > 0 ? r.frames / (r.ms / 1000) : 0);
const round = (n: number) => Math.round(n * 10) / 10;

async function requireBench(page: Page): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await page.evaluate(() => window.__reactionLoad !== undefined))) {
    if (Date.now() > deadline) throw new Error('load seam missing: window.__reactionLoad is undefined (the page entry must load load-bench.ts when __REACTION_LOAD_E2E__ is set)');
    await page.waitForTimeout(100);
  }
}

/**
 * Runs the load on an open page and checks spec 5.7; `errors` collects the page's console errors. Only `gate` targets fail
 * the run: spec 5.7 measures the desktop build, and headless Chromium's software compositing of 42 canvases dips the web
 * build's page rAF under load (user, 25 Nov), so the web target only records its numbers (deferred when below).
 */
async function measure(page: Page, target: string, kind: string, errors: string[], gate: boolean): Promise<void> {
  await requireBench(page);
  test.skip(!(await page.evaluate(() => window.__reactionLoad!.assets)), NO_ASSETS);
  const made = await page.evaluate(() => window.__reactionLoad!.rendererKind());
  test.skip(made !== kind, `${kind}: not registered in ReactionRendererFactory (got ${made})`);

  const run = await page.evaluate((o) => window.__reactionLoad!.run(o), { small: SMALL, seconds: SECONDS, smallPx: SMALL_PX, bigPx: BIG_PX });
  const probes = await readProbes(page);
  expect(probes.longTaskSupported).toBe(true);

  const windowEnd = run.start + SECONDS * 1000;
  const longTasks = probes.longTasks.filter((t) => t.start >= run.start && t.start < windowEnd && t.duration > LONG_TASK_MS);
  const worstTask = probes.longTasks.filter((t) => t.start >= run.start && t.start < windowEnd).reduce((m, t) => Math.max(m, t.duration), 0);
  const fps = fpsWindows(probes.frames, run.start, windowEnd);
  const minFps = fps.length > 0 ? Math.min(...fps) : 0;
  const avgFps = fps.length > 0 ? fps.reduce((a, b) => a + b, 0) / fps.length : 0;
  const rates = run.plays.map((p) => ({ ...p, fps: playFps(p.result) }));
  const slow = rates.filter((p) => p.fps < PLAY_FPS_MIN);
  const small = rates.filter((p) => p.size === 'small').map((p) => p.fps);
  const big = rates.filter((p) => p.size === 'big').map((p) => p.fps);
  const lowest = (xs: number[]) => (xs.length > 0 ? round(Math.min(...xs)) : 'n/a');
  const notStarted = rates.filter((p) => p.result === null).length;
  const failed = rates.filter((p) => p.result?.outcome === 'failed').length;

  const pass = longTasks.length === 0 && fps.length === SECONDS && minFps >= PAGE_FPS_MIN && slow.length === 0 && notStarted === 0;
  const measured = `${target}/${kind}: ${run.plays.length} plays (${SMALL} small @${SMALL_PX}px + big effect+activate @${BIG_PX}px), `
    + `${notStarted} not started, ${failed} failed; long tasks > ${LONG_TASK_MS} ms: ${longTasks.length} (worst ${Math.round(worstTask)} ms); `
    + `page rAF min ${minFps} / avg ${round(avgFps)} fps over ${fps.length} x 1 s [${fps.join(', ')}]; `
    + `play fps min small ${lowest(small)}, big ${lowest(big)}; ${slow.length} plays < ${PLAY_FPS_MIN} fps`;
  recordCheck({
    row: 'animation',
    name: `load-${target}-${kind}`,
    measured,
    threshold: `0 long tasks > ${LONG_TASK_MS} ms, every 1 s rAF window >= ${PAGE_FPS_MIN} fps, every play >= ${PLAY_FPS_MIN} frames/s${gate ? '' : ' (record-only: desktop gates)'}`,
    status: pass ? 'pass' : gate ? 'fail' : 'deferred',
    tier: 'playwright',
  });
  console.log(`[reaction load] ${measured}`);
  if (run.logs.length > 0 || errors.length > 0) console.log(`[reaction load] ${target}/${kind} logs: ${[...run.logs, ...errors].join(' | ')}`);

  if (!gate) return;
  expect(notStarted, `plays the renderer refused (logs: ${run.logs.join(' | ')})`).toBe(0);
  expect(slow.map((p) => `${p.label}: ${p.result?.outcome} ${p.result?.frames} frames in ${Math.round(p.result?.ms ?? 0)} ms`), `plays under ${PLAY_FPS_MIN} frames/s`).toEqual([]);
  expect(longTasks, 'long tasks during the load').toEqual([]);
  expect(fps, `page rAF per 1 s window (>= ${PAGE_FPS_MIN})`).toHaveLength(SECONDS);
  expect(minFps, 'lowest 1 s page rAF window').toBeGreaterThanOrEqual(PAGE_FPS_MIN);
}

test.describe('reaction animation load: 40 small + 1 big (web build)', () => {
  test.setTimeout(60_000);
  let target: Target;
  let browser: Browser;

  test.beforeAll(async () => {
    target = await startTarget();
    browser = await chromium.launch({ headless: true });
  });
  test.afterAll(async () => {
    await browser?.close();
    await target?.close();
  });

  for (const kind of KINDS) {
    test(`${kind}: no long task, page >= 55 fps, every play >= 50 fps`, async () => {
      // No bypassCSP: the web server's real CSP (script-src 'self' 'wasm-unsafe-eval', worker-src 'self') applies.
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      await context.addInitScript(() => { window.__REACTION_LOAD_E2E__ = true; });
      await installProbes(context);
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.text()); });
      page.on('pageerror', (e) => errors.push(e.message));
      try {
        await page.goto(target.url);
        await measure(page, 'web', kind, errors, false);
      } finally {
        await context.close();
      }
    });
  }
});

// The packaged renderer: the desktop CSP adds Trusted Types, so the animation worker URL goes through the policy.
test.describe('reaction animation load: 40 small + 1 big (desktop build)', () => {
  test.setTimeout(90_000);
  const built = process.env.DESKFLOW_E2E_PACKAGED === '1' || fs.existsSync(path.resolve('.vite/build/main.cjs'));

  for (const kind of KINDS) {
    test(`${kind}: no long task, page >= 55 fps, every play >= 50 fps`, async () => {
      test.skip(!built, 'no desktop build: run electron-forge package first');
      let app: ElectronApplication | undefined;
      try {
        const launched = await launchApp();
        app = launched.app;
        const page = launched.page;
        const errors: string[] = [];
        page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.text()); });
        page.on('pageerror', (e) => errors.push(e.message));
        await app.context().addInitScript(() => { window.__REACTION_LOAD_E2E__ = true; });
        await installProbes(app.context());
        await page.reload();
        await measure(page, 'desktop', kind, errors, true);
      } finally {
        await app?.close();
      }
    });
  }
});
