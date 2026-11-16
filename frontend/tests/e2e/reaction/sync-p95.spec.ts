import { chromium, expect, test, type Browser } from '@playwright/test';
import { KR1, type E2EBootstrap } from '../../helpers/reaction/contract';
import { recordCheck } from '../../helpers/reaction/report';
import { percentile } from '../../helpers/reaction/stats';
import { startSpecWsServer, type SpecWsServer } from '../../helpers/reaction/ws-bridge';
import { openDevice, requireHarness, startTarget, type Target } from './target';

const CATALOG = ['love@1', 'laugh@1', 'fire@1', 'party@1', 'heart@1', 'clap@1'];
const CONV = 'conv-1';
const MESSAGES = 200;
const TAP_INTERVAL_MS = 100;
const SETTLE_MS = 5000;

let bridge: SpecWsServer;
let target: Target;
let browser: Browser;

test.describe('KR1 sync convergence', () => {
  test.setTimeout(120_000);

  test.beforeAll(async () => {
    bridge = await startSpecWsServer({ catalog: CATALOG, oneWayMs: KR1.latencyOneWayMs, jitterMs: KR1.latencyJitterMs, seed: 1 });
    bridge.core.addMember(CONV, 'u1');
    bridge.core.addMember(CONV, 'u2');
    bridge.core.seedMessages(CONV, MESSAGES);
    target = await startTarget();
    browser = await chromium.launch({ headless: true });
  });

  test.afterAll(async () => {
    await browser?.close();
    await target?.close();
    await bridge?.close();
  });

  test('p95 of A-tap to B-shown over 200 reactions is <= 1000 ms', async () => {
    const bootA: E2EBootstrap = { serverUrl: bridge.url, assetBaseUrl: bridge.assetBaseUrl, userId: 'u1', deviceId: 'device-a', conversations: [CONV] };
    const bootB: E2EBootstrap = { serverUrl: bridge.url, assetBaseUrl: bridge.assetBaseUrl, userId: 'u2', deviceId: 'device-b', conversations: [CONV] };
    const a = await openDevice(browser, target, bootA);
    const b = await openDevice(browser, target, bootB);
    try {
      await requireHarness(a.page);
      await requireHarness(b.page);

      // B records the first time it shows A's react on each message, before A starts.
      await b.page.evaluate(
        ({ conv, keys }) => {
          const store = window as unknown as { __kr1Confirmed?: Record<number, number> };
          const confirmed: Record<number, number> = {};
          store.__kr1Confirmed = confirmed;
          window.__reactionHarness!.onReactsChange((c) => {
            if (c.convId !== conv) return;
            if (!c.view.rows.some((r) => r.userId === 'u1' && r.reactKey === keys[c.messageSeq % keys.length] && r.count === 1)) return;
            if (!(c.messageSeq in confirmed)) confirmed[c.messageSeq] = Date.now();
          });
        },
        { conv: CONV, keys: CATALOG.map((id) => id.slice(0, id.indexOf('@'))) },
      );

      // A taps message i every 100 ms and stamps the time right after tap returns (index i - 1).
      const selectedAt = await a.page.evaluate(
        ({ conv, frames, count, every }) =>
          new Promise<number[]>((resolve) => {
            const harness = window.__reactionHarness!;
            const times: number[] = [];
            let i = 1;
            const timer = setInterval(() => {
              harness.tap(conv, i, frames[i % frames.length] as string);
              times.push(Date.now());
              i += 1;
              if (i > count) {
                clearInterval(timer);
                resolve(times);
              }
            }, every);
          }),
        { conv: CONV, frames: CATALOG, count: KR1.convergenceReactions, every: TAP_INTERVAL_MS },
      );

      await b.page
        .waitForFunction(
          (count) => Object.keys((window as unknown as { __kr1Confirmed: Record<number, number> }).__kr1Confirmed).length >= count,
          KR1.convergenceReactions,
          { timeout: SETTLE_MS, polling: 100 },
        )
        .catch(() => undefined);
      const confirmedAt = await b.page.evaluate(() => ({ ...(window as unknown as { __kr1Confirmed: Record<number, number> }).__kr1Confirmed }));

      const latencies: number[] = [];
      const missing: number[] = [];
      selectedAt.forEach((sent, idx) => {
        const seen = confirmedAt[idx + 1];
        if (seen === undefined) missing.push(idx + 1);
        else latencies.push(seen - sent);
      });
      const pick = (p: number) => (latencies.length > 0 ? percentile(latencies, p) : Number.NaN);
      const p50 = pick(50);
      const p95 = pick(95);
      const p99 = pick(99);
      const missingText = missing.length > 0 ? `, ${missing.length} never confirmed within ${SETTLE_MS} ms (messages ${missing.slice(0, 10).join(',')}${missing.length > 10 ? ',...' : ''})` : '';

      recordCheck({
        row: 'sync',
        name: 'p95-convergence',
        measured: `p95=${p95}ms p50=${p50}ms p99=${p99}ms${missingText}`,
        threshold: `p95 <= ${KR1.convergenceP95Ms} ms over ${KR1.convergenceReactions} reactions, all converge`,
        status: missing.length === 0 && latencies.length > 0 && p95 <= KR1.convergenceP95Ms ? 'pass' : 'fail',
        tier: 'playwright',
      });

      expect(selectedAt).toHaveLength(KR1.convergenceReactions);
      expect(missing, `messages that B never showed as confirmed within ${SETTLE_MS} ms`).toEqual([]);
      expect(p95).toBeLessThanOrEqual(KR1.convergenceP95Ms);
    } finally {
      await a.context.close();
      await b.context.close();
    }
  });
});
