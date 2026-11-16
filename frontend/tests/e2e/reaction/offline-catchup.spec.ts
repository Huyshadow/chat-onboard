import { chromium, expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { KR1, type E2EBootstrap, type ReactRow } from '../../helpers/reaction/contract';
import { addOp } from '../../helpers/reaction/ops';
import { recordCheck } from '../../helpers/reaction/report';
import type { Actor } from '../../helpers/reaction/spec-core';
import { startSpecWsServer, type SpecWsServer } from '../../helpers/reaction/ws-bridge';
import { openDevice, requireHarness, startTarget, type Target } from './target';

const CATALOG = ['love@1', 'laugh@1', 'fire@1', 'party@1', 'heart@1', 'clap@1'];
const CONV = 'conv-1';
const CONV_BLOCKED = 'conv-2';
const MESSAGES = 60;
const PEER: Actor = { userId: 'u1', deviceId: 'peer-device' };

let bridge: SpecWsServer;
let target: Target;
let browser: Browser;
let opCounter = 0;

function injectAdd(actor: Actor, conv: string, seq: number, reactId: string): void {
  opCounter += 1;
  const reply = bridge.inject(actor, addOp(`peer-op-${opCounter}`, reactId, 1, seq, conv));
  if (reply.type !== 'ACK' || reply.outcome !== 'APPLIED') throw new Error(`peer op ${opCounter} not applied: ${JSON.stringify(reply)}`);
}

/** The server's counts on a message, in the order a view lists them. */
function serverRows(actor: Actor, conv: string, seq: number): ReactRow[] {
  return (bridge.core.message(actor, conv, seq)?.rows ?? [])
    .sort((a, b) => (a.userId === b.userId ? (a.reactKey < b.reactKey ? -1 : 1) : a.userId < b.userId ? -1 : 1));
}

// Playwright's offline mode does not reliably close open sockets, so prove the bridge saw the disconnect.
async function goOffline(page: Page, context: BrowserContext, deviceId: string): Promise<void> {
  await page.evaluate(() => window.__reactionHarness!.setOnline(false));
  await context.setOffline(true);
  const deadline = Date.now() + 5000;
  while (bridge.connections().some((c) => c.deviceId === deviceId)) {
    if (Date.now() > deadline) throw new Error(`device ${deviceId} still connected to the bridge 5 s after going offline`);
    await page.waitForTimeout(50);
  }
}

test.describe('KR1 offline catch-up', () => {
  test.setTimeout(120_000);

  test.beforeAll(async () => {
    bridge = await startSpecWsServer({ catalog: CATALOG, oneWayMs: KR1.latencyOneWayMs, jitterMs: KR1.latencyJitterMs, seed: 1 });
    // Disjoint second members: the device under test syncs only its own conversation, so its eventCursor
    // (the minimum over synced conversations) is compared with that conversation's high water alone.
    bridge.core.addMember(CONV, 'u1');
    bridge.core.addMember(CONV, 'u2');
    bridge.core.addMember(CONV_BLOCKED, 'u1');
    bridge.core.addMember(CONV_BLOCKED, 'u3');
    for (const conv of [CONV, CONV_BLOCKED]) bridge.core.seedMessages(conv, MESSAGES);
    target = await startTarget();
    browser = await chromium.launch({ headless: true });
  });

  test.afterAll(async () => {
    await browser?.close();
    await target?.close();
    await bridge?.close();
  });

  test('50 peer changes while offline plus 5 local taps: converge, no replay, every tap committed once', async () => {
    const boot: E2EBootstrap = { serverUrl: bridge.url, assetBaseUrl: bridge.assetBaseUrl, userId: 'u2', deviceId: 'device-b', conversations: [CONV] };
    const me = { userId: 'u2', deviceId: 'device-b' };
    const { context, page } = await openDevice(browser, target, boot);
    try {
      await requireHarness(page);
      await goOffline(page, context, 'device-b');

      for (let seq = 1; seq <= KR1.offlinePeerChanges; seq += 1) injectAdd(PEER, CONV, seq, CATALOG[seq % CATALOG.length] as string);

      const localSeqs = Array.from({ length: KR1.offlineLocalOps }, (_, i) => KR1.offlinePeerChanges + 1 + i);
      await page.evaluate(
        ({ conv, seqs, frames }) => {
          for (const seq of seqs) window.__reactionHarness!.tap(conv, seq, frames[seq % frames.length] as string);
        },
        { conv: CONV, seqs: localSeqs, frames: CATALOG },
      );

      await context.setOffline(false);
      await page.evaluate(async () => {
        await window.__reactionHarness!.setOnline(true);
        await window.__reactionHarness!.quiesce();
      });

      const touched = [...Array.from({ length: KR1.offlinePeerChanges }, (_, i) => i + 1), ...localSeqs];
      const inspected = bridge.core.inspect();
      const views = await page.evaluate(
        ({ conv, seqs }) => seqs.map((seq) => ({ seq, view: window.__reactionHarness!.reactsOf(conv, seq) })),
        { conv: CONV, seqs: touched },
      );
      const mismatches = views.filter(({ seq, view }) => !view || view.pending || JSON.stringify(view.rows) !== JSON.stringify(serverRows(me, CONV, seq)));
      const stats = await page.evaluate(() => window.__reactionHarness!.stats());
      const highWater = bridge.core.highWater(CONV);

      const localOpIds = inspected.received
        .filter((r) => r.actor.deviceId === 'device-b' && localSeqs.includes(Number(r.op.message_seq)))
        .map((r) => r.op.op_id);
      const uniqueOpIds = [...new Set(localOpIds)];
      const commitCounts = uniqueOpIds.map((id) => inspected.ops.get(id) ?? 0);
      const opsOk = uniqueOpIds.length === KR1.offlineLocalOps && commitCounts.every((n) => n === 1);

      const catchupOk = mismatches.length === 0 && stats.eventCursor === highWater;
      recordCheck({
        row: 'o2o',
        name: 'e2e-catchup',
        measured: `${mismatches.length}/${touched.length} messages differ from server, eventCursor ${stats.eventCursor} vs high water ${highWater}`,
        threshold: 'all touched messages equal server counts, eventCursor == high water',
        status: catchupOk ? 'pass' : 'fail',
        tier: 'playwright',
      });
      recordCheck({
        row: 'o2o',
        name: 'no-replay-animation',
        measured: `playCalls=${stats.playCalls}`,
        threshold: 'playCalls == 0',
        status: stats.playCalls === 0 ? 'pass' : 'fail',
        tier: 'playwright',
      });
      recordCheck({
        row: 'o2o',
        name: 'offline-taps-committed-once',
        measured: `${uniqueOpIds.length} local op ids, commit counts [${commitCounts.join(',')}], outboxSize=${stats.outboxSize}`,
        threshold: `${KR1.offlineLocalOps} ops each committed exactly once, outboxSize == 0`,
        status: opsOk && stats.outboxSize === 0 ? 'pass' : 'fail',
        tier: 'playwright',
      });
      recordCheck({
        row: 'o2o',
        name: 'offline-taps-survive-reload',
        measured: 'not built: unanswered taps live in memory for 19 Nov (Notion multi-react, section 4)',
        threshold: 'taps made offline still sent after a reload',
        status: 'deferred',
        tier: 'playwright',
      });

      expect(mismatches, 'messages whose client view differs from the server').toEqual([]);
      expect(stats.playCalls).toBe(0);
      expect(stats.eventCursor).toBe(highWater);
      expect(uniqueOpIds).toHaveLength(KR1.offlineLocalOps);
      expect(commitCounts).toEqual(uniqueOpIds.map(() => 1));
      expect(stats.outboxSize).toBe(0);
    } finally {
      await context.close();
    }
  });

  test('with react assets blocked, a local tap and a received change still confirm', async () => {
    const boot: E2EBootstrap = { serverUrl: bridge.url, assetBaseUrl: bridge.assetBaseUrl, userId: 'u3', deviceId: 'device-b-blocked', conversations: [CONV_BLOCKED] };
    const { context, page } = await openDevice(browser, target, boot);
    try {
      await context.route(boot.assetBaseUrl + '**', (route) => route.abort());
      await requireHarness(page);

      await page.evaluate(async ({ conv, frame }) => {
        window.__reactionHarness!.tap(conv, 1, frame);
        await window.__reactionHarness!.quiesce();
      }, { conv: CONV_BLOCKED, frame: CATALOG[0] as string });
      const local = await page.evaluate((conv) => window.__reactionHarness!.reactsOf(conv, 1), CONV_BLOCKED);

      injectAdd(PEER, CONV_BLOCKED, 2, CATALOG[1] as string);
      await page.waitForFunction(
        (conv) => (window.__reactionHarness!.reactsOf(conv, 2)?.rows.length ?? 0) > 0,
        CONV_BLOCKED,
        { timeout: 10_000, polling: 100 },
      );
      await page.evaluate(() => window.__reactionHarness!.quiesce());
      const received = await page.evaluate((conv) => window.__reactionHarness!.reactsOf(conv, 2), CONV_BLOCKED);

      expect(local).toEqual(expect.objectContaining({ rows: [{ userId: 'u3', reactKey: 'love', count: 1 }], pending: false }));
      expect(received).toEqual(expect.objectContaining({ rows: [{ userId: 'u1', reactKey: 'laugh', count: 1 }], pending: false }));
    } finally {
      await context.close();
    }
  });
});
