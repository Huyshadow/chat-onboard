import { chromium, expect, test, type Browser } from '@playwright/test';
import { KR1, type E2EBootstrap } from '../../helpers/reaction/contract';
import { recordCheck } from '../../helpers/reaction/report';
import { fpsWindows, maxInRollingWindow, shareAtLeast } from '../../helpers/reaction/stats';
import { startSpecWsServer, type SpecWsServer } from '../../helpers/reaction/ws-bridge';
import { readProbes } from './probes';
import { openDevice, requireHarness, startTarget, type Target } from './target';

const CATALOG = ['love@1', 'laugh@1', 'fire@1', 'party@1', 'heart@1', 'clap@1'];
const CONV = 'conv-1';
const USER = 'user-a';
const DEVICE = 'device-a';

let bridge: SpecWsServer;
let target: Target;
let browser: Browser;

test.describe('KR1 spam', () => {
  test.setTimeout(120_000);

  test.beforeAll(async () => {
    bridge = await startSpecWsServer({ catalog: CATALOG, oneWayMs: KR1.latencyOneWayMs, jitterMs: KR1.latencyJitterMs, seed: 1 });
    bridge.core.addMember(CONV, USER);
    bridge.core.seedMessages(CONV, 10);
    target = await startTarget();
    browser = await chromium.launch({ headless: true });
  });

  test.afterAll(async () => {
    await browser?.close();
    await target?.close();
    await bridge?.close();
  });

  test('20 taps/s for 10 s: throttled ops, last tap wins, 50 fps', async () => {
    const boot: E2EBootstrap = { serverUrl: bridge.url, assetBaseUrl: bridge.assetBaseUrl, userId: USER, deviceId: DEVICE, conversations: [CONV] };
    const { context, page } = await openDevice(browser, target, boot);
    try {
      await requireHarness(page);

      const run = await page.evaluate(
        ({ conv, frames, perSec, seconds }) =>
          new Promise<{ start: number; end: number; lastFrame: string }>((resolve) => {
            const harness = window.__reactionHarness!;
            const total = perSec * seconds;
            const start = performance.now();
            let tapped = 0;
            let lastFrame = frames[0] as string;
            const timer = setInterval(() => {
              lastFrame = frames[tapped % frames.length] as string;
              harness.select(conv, 1, lastFrame);
              tapped += 1;
              if (tapped >= total) {
                clearInterval(timer);
                const end = performance.now();
                void harness.quiesce().then(() => resolve({ start, end, lastFrame }));
              }
            }, 1000 / perSec);
          }),
        { conv: CONV, frames: CATALOG, perSec: KR1.spamTapsPerSec, seconds: KR1.spamSeconds },
      );

      const probes = await readProbes(page);
      const final = await page.evaluate((conv) => window.__reactionHarness!.frameOf(conv, 1), CONV);
      const ops = bridge.arrivals(DEVICE).filter((a) => a.type === 'FRAME_SELECT' || a.type === 'FRAME_REMOVE');
      const times = ops.map((a) => a.at);
      const maxPerSec = maxInRollingWindow(times, 1000);
      const share = shareAtLeast(fpsWindows(probes.frames, run.start, run.end), KR1.fpsMin);
      const lastOk = final?.frameId === run.lastFrame && final.status === 'confirmed';

      recordCheck({
        row: 'spam',
        name: 'req-per-sec',
        measured: `max ${maxPerSec} ops in any 1 s, ${ops.length} ops total`,
        threshold: `<= ${KR1.spamMaxReqPerSec} per rolling 1 s`,
        status: ops.length > 0 && maxPerSec <= KR1.spamMaxReqPerSec ? 'pass' : 'fail',
        tier: 'playwright',
      });
      recordCheck({
        row: 'spam',
        name: 'last-tap-wins',
        measured: `final ${final ? `${final.frameId} (${final.status})` : 'null'}, last tapped ${run.lastFrame}`,
        threshold: 'last tap confirmed',
        status: lastOk ? 'pass' : 'fail',
        tier: 'playwright',
      });
      recordCheck({
        row: 'spam',
        name: 'fps-during-spam',
        measured: `${(share * 100).toFixed(1)}% of 1 s windows >= ${KR1.fpsMin} fps`,
        threshold: `>= ${KR1.fpsWindowShare * 100}% of 1 s windows >= ${KR1.fpsMin} fps`,
        status: share >= KR1.fpsWindowShare ? 'pass' : 'fail',
        tier: 'playwright',
      });

      expect(ops.length).toBeGreaterThan(0);
      expect(maxPerSec).toBeLessThanOrEqual(KR1.spamMaxReqPerSec);
      expect(final).toEqual(expect.objectContaining({ frameId: run.lastFrame, status: 'confirmed' }));
      expect(probes.frames.length).toBeGreaterThan(0);
      expect(share).toBeGreaterThanOrEqual(KR1.fpsWindowShare);
    } finally {
      await context.close();
    }
  });
});
