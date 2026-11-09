import { chromium, expect, test, type Browser } from '@playwright/test';
import { KR1, type E2EBootstrap } from '../../helpers/reaction/contract';
import { recordCheck } from '../../helpers/reaction/report';
import { fpsWindows, percentile } from '../../helpers/reaction/stats';
import { startSpecWsServer, type SpecWsServer } from '../../helpers/reaction/ws-bridge';
import { readProbes } from './probes';
import { openDevice, requireHarness, startTarget, type Target } from './target';

const CATALOG = ['love@1', 'laugh@1', 'fire@1', 'party@1', 'heart@1', 'clap@1'];
const CONV = 'conv-1';
const USER = 'user-a';
const DEVICE = 'device-a';
const MESSAGES = 10;

let bridge: SpecWsServer;
let target: Target;
let browser: Browser;

test.describe('animation baseline (noise scenario placeholder)', () => {
  test.setTimeout(120_000);

  test.beforeAll(async () => {
    bridge = await startSpecWsServer({ catalog: CATALOG, oneWayMs: KR1.latencyOneWayMs, jitterMs: KR1.latencyJitterMs, seed: 1 });
    bridge.core.addMember(CONV, USER);
    bridge.core.seedMessages(CONV, MESSAGES);
    target = await startTarget();
    browser = await chromium.launch({ headless: true });
  });

  test.afterAll(async () => {
    await browser?.close();
    await target?.close();
    await bridge?.close();
  });

  test('records fps and long tasks under chatter plus taps (deferred)', async () => {
    const boot: E2EBootstrap = { serverUrl: bridge.url, assetBaseUrl: bridge.assetBaseUrl, userId: USER, deviceId: DEVICE, conversations: [CONV] };
    const { context, page } = await openDevice(browser, target, boot);
    try {
      await requireHarness(page);

      const run = await page.evaluate(
        ({ conv, frames, messages, perSec, seconds }) =>
          new Promise<{ start: number; end: number }>((resolve) => {
            const harness = window.__reactionHarness!;
            const total = perSec * seconds;
            const start = performance.now();
            let tapped = 0;
            // Chatter: 5 ms of main-thread work every 50 ms.
            const chatter = setInterval(() => {
              const until = performance.now() + 5;
              while (performance.now() < until) { /* simulated work */ }
            }, 50);
            const timer = setInterval(() => {
              harness.select(conv, (tapped % messages) + 1, frames[tapped % frames.length] as string);
              tapped += 1;
              if (tapped >= total) {
                clearInterval(timer);
                clearInterval(chatter);
                const end = performance.now();
                void harness.quiesce().then(() => resolve({ start, end }));
              }
            }, 1000 / perSec);
          }),
        { conv: CONV, frames: CATALOG, messages: MESSAGES, perSec: KR1.spamTapsPerSec, seconds: KR1.spamSeconds },
      );

      const probes = await readProbes(page);
      expect(probes.frames.length).toBeGreaterThan(0);
      expect(probes.longTaskSupported).toBe(true);

      const windows = fpsWindows(probes.frames, run.start, run.end);
      const fpsText = windows.length > 0
        ? `min ${Math.min(...windows)} fps, median ${percentile(windows, 50)} fps over ${windows.length} windows`
        : 'no complete 1 s window';
      const longTasks = probes.longTasks.filter((t) => t.start >= run.start && t.start < run.end && t.duration > KR1.longTaskMs);

      recordCheck({ row: 'animation', name: 'fps-noise', measured: fpsText, threshold: `>= ${KR1.fpsWindowShare * 100}% of 1 s windows >= ${KR1.fpsMin} fps`, status: 'deferred', tier: 'playwright' });
      recordCheck({ row: 'animation', name: 'longtasks-noise', measured: `${longTasks.length} long tasks > ${KR1.longTaskMs} ms`, threshold: `0 long tasks > ${KR1.longTaskMs} ms`, status: 'deferred', tier: 'playwright' });
    } finally {
      await context.close();
    }
  });
});
