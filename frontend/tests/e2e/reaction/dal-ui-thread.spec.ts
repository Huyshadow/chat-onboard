import { chromium, expect, test, type Browser } from '@playwright/test';
import { KR1, type E2EBootstrap, type FrameSelectOp } from '../../helpers/reaction/contract';
import { recordCheck } from '../../helpers/reaction/report';
import type { Actor } from '../../helpers/reaction/spec-core';
import { startSpecWsServer, type SpecWsServer } from '../../helpers/reaction/ws-bridge';
import { readProbes } from './probes';
import { openDevice, requireHarness, startTarget, type Target } from './target';

const CATALOG = ['love@1', 'laugh@1', 'fire@1', 'party@1', 'heart@1', 'clap@1'];
const CONV = 'conv-1';
const MESSAGES = 200;
const PEER: Actor = { userId: 'u1', deviceId: 'peer-device' };

let bridge: SpecWsServer;
let target: Target;
let browser: Browser;
let opCounter = 0;

function injectSelect(actor: Actor, conv: string, seq: number, frameId: string): void {
  const current = bridge.core.message(actor, conv, seq);
  if (!current) throw new Error(`peer cannot see message ${conv}:${seq}`);
  opCounter += 1;
  const op: FrameSelectOp = {
    schema_version: 1,
    type: 'FRAME_SELECT',
    op_id: `peer-op-${opCounter}`,
    conversation_id: conv,
    message_seq: String(seq),
    frame_asset_id: frameId,
    base_revision: String(current.frame_revision),
  };
  const reply = bridge.inject(actor, op);
  if (reply.type !== 'ACK' || reply.outcome !== 'APPLIED') throw new Error(`peer op ${op.op_id} not applied: ${JSON.stringify(reply)}`);
}

test.describe('KR1 DAL writes vs UI thread', () => {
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

  test('1,000 received changes during catch-up cause no long task', async () => {
    const boot: E2EBootstrap = { serverUrl: bridge.url, assetBaseUrl: bridge.assetBaseUrl, userId: 'u2', deviceId: 'device-b', conversations: [CONV] };
    const { context, page } = await openDevice(browser, target, boot);
    try {
      await requireHarness(page);

      await page.evaluate(() => window.__reactionHarness!.setOnline(false));
      await context.setOffline(true);
      const deadline = Date.now() + 5000;
      while (bridge.connections().some((c) => c.deviceId === 'device-b')) {
        if (Date.now() > deadline) throw new Error('device device-b still connected to the bridge 5 s after going offline');
        await page.waitForTimeout(50);
      }

      // 5 sequential changes per message; consecutive frames always differ, so every op is applied.
      const perMessage = KR1.dalWrites / MESSAGES;
      for (let seq = 1; seq <= MESSAGES; seq += 1) {
        for (let k = 0; k < perMessage; k += 1) injectSelect(PEER, CONV, seq, CATALOG[(seq + k) % CATALOG.length] as string);
      }

      const start = await page.evaluate(() => performance.now());
      await context.setOffline(false);
      const end = await page.evaluate(async () => {
        await window.__reactionHarness!.setOnline(true);
        await window.__reactionHarness!.quiesce();
        return performance.now();
      });

      const probes = await readProbes(page);
      expect(probes.longTaskSupported).toBe(true);
      const inWindow = probes.longTasks.filter((t) => t.start >= start && t.start <= end);
      const stats = await page.evaluate(() => window.__reactionHarness!.stats());
      const highWater = bridge.core.highWater(CONV);
      const catchupMs = Math.round(end - start);
      const worst = inWindow.reduce((m, t) => Math.max(m, t.duration), 0);

      recordCheck({
        row: 'dal',
        name: 'no-longtask-during-writes',
        measured: `${inWindow.length} long tasks (worst ${Math.round(worst)} ms) during ${catchupMs} ms catch-up of ${KR1.dalWrites} changes; eventCursor ${stats.eventCursor} vs high water ${highWater}, playCalls=${stats.playCalls}`,
        threshold: `0 long tasks > ${KR1.longTaskMs} ms, eventCursor == high water, playCalls == 0`,
        status: inWindow.length === 0 && stats.eventCursor === highWater && stats.playCalls === 0 ? 'pass' : 'fail',
        tier: 'playwright',
      });

      expect(inWindow, 'long tasks during catch-up').toHaveLength(0);
      expect(stats.eventCursor).toBe(highWater);
      expect(stats.playCalls).toBe(0);
    } finally {
      await context.close();
    }
  });
});
