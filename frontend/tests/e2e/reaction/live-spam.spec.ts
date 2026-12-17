import { expect, test } from '@playwright/test';
import { recordCheck } from '../../helpers/reaction/report';
import { recordSeries } from '../../helpers/reaction/series';
import { maxInRollingWindow } from '../../helpers/reaction/stats';
import {
  KEY_OF, LIVE_SKIP, barSettledAfterFirstTap, barStill, LONG_TASK_MS, REACT_LABELS, WireDevice, accountName, addUsers, chipOf, createGroup, everyMs, liveEnv, messageRows, nonZero,
  openBar, openLiveDevice, clientMode, statusOf, pageNow, pause, probeControl, pullTruth, readCounts, readPlays, readWindow, readTotals, runId, saveLiveSeries, startCsProxy, startLiveWeb, watchTotals,
} from './live';

// OKR criterion 2 (spam): the viewer taps 20 times a second for 10 s on one message (50 ms apart, mixed emoji, real pointer
// clicks), all on the bar's six reacts: the chip only shows (a click opens the reactions dialog), so it takes no taps. The REACT frames the page sends are counted at the chat server's door (a TCP proxy), resends included.
// Run: bash scripts/test-live.sh ui tests/e2e/reaction/live-spam.spec.ts  (HEADED=1 opens a visible window)

const TAPS_PER_SEC = 20;
const STEP_MS = 1000 / TAPS_PER_SEC;
const BAR_TAPS = 200;
const REQ_MAX = 2;
const FPS_MIN = 50;
const WAIVER = 'waived by user 1 Dec (flush was 300 ms then; now 500 ms)';

const live = liveEnv();

test.describe('live OKR 2: reaction spam', () => {
  test.skip(!live, LIVE_SKIP);

  test('20 taps/s for 10 s: requests/s, every tap counted once on the server, fps and long tasks', async () => {
    test.setTimeout(240_000);
    const env = live!;
    const run = runId();
    const viewer = accountName(run, 'spammer');
    const author = accountName(run, 'author');
    const others = [accountName(run, 'member1'), accountName(run, 'member2')];
    const title = `okr-spam-${run}`;
    addUsers(env, [viewer, author, ...others]);
    const conv = await createGroup(env, viewer, [author, ...others], title);
    const authorWire = await WireDevice.connect(env, author, 'author');
    const proxy = await startCsProxy(env);
    const web = await startLiveWeb(env, proxy, process.env.HEADED === '1');
    try {
      const body = `okr spam target ${run}`;
      const sent = await authorWire.send(conv, body);
      const msgId = sent?.server_id ?? 0;
      expect(msgId, 'the target message was not saved').toBeGreaterThan(0);

      const { page, errors } = await openLiveDevice(web, env, viewer, title);
      const msg = messageRows(page).filter({ hasText: body });
      await expect(msg).toBeVisible({ timeout: 30_000 });
      await watchTotals(page, body);

      // What the person intended, tap by tap: the model the server's counts are compared with.
      const ledger: Record<string, number> = {};
      const tapped = (key: string) => { ledger[key] = (ledger[key] ?? 0) + 1; };

      // Open the bar and learn where the six reacts are; the pointer is then moved from react to react by the taps themselves.
      await openBar(page, msg);
      await barStill(page);
      const first = Array.from({ length: BAR_TAPS }, () => REACT_LABELS[Math.floor(Math.random() * REACT_LABELS.length)]!);

      const start = await pageNow(page);
      const began = Date.now();
      let clicks = 0;
      await everyMs(BAR_TAPS, STEP_MS, async (i) => {
        const key = KEY_OF[first[i]!]!;
        // The first accepted tap adds a reaction chip and can move the row. Read the current icon position
        // each time so later real pointer clicks still hit the reaction the ledger records.
        const box = await page.getByRole('menuitem', { name: first[i]!, exact: true }).boundingBox();
        if (!box) throw new Error(`the open bar has no ${first[i]}`);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        if (i === 0) await barSettledAfterFirstTap(page);
        tapped(key);
        clicks += 1;
      });
      const end = await pageNow(page);
      const spamMs = Date.now() - began;

      const measured = await readWindow(page, start, end);
      const plays = await readPlays(page);
      const control = await probeControl(page);
      expect(control, 'the long-task probe did not see an injected 120 ms block').toBe(true);

      // Settle: every tap is a pending op until the server answers; wait until the server's counts stop moving at the ledger's total.
      const want = nonZero(ledger);
      const wantTotal = Object.values(want).reduce((a, b) => a + b, 0);
      let truth = (await pullTruth(env, viewer, conv, [msgId])).get(msgId)!;
      const settleBy = Date.now() + 60_000;
      while (Date.now() < settleBy && Object.values(truth.counts).reduce((a, b) => a + b, 0) < wantTotal) {
        await pause(500);
        truth = (await pullTruth(env, viewer, conv, [msgId])).get(msgId)!;
      }
      const settledMs = Date.now() - began - spamMs;
      await pause(2_000);
      truth = (await pullTruth(env, viewer, conv, [msgId])).get(msgId)!;
      const server = nonZero(truth.counts);
      // The page catches up through the ACKs and the pulls: give it time, and say how long it took (or what it shows when it never does).
      let shown = await readCounts(msg);
      const shownBy = Date.now() + 15_000;
      while (Date.now() < shownBy && JSON.stringify(nonZero(shown)) !== JSON.stringify(want)) {
        await pause(500);
        shown = await readCounts(msg).catch(() => shown);
      }
      const series = await readTotals(page);
      // kr2-totals: the page's total for the message over time (ms since the first tap), kept whole in the run's series.
      recordSeries('kr2-totals', series.map((p) => ({ t_ms: p.t - began, total: p.v === '' ? null : Number(p.v) })));
      console.log(`[okr 2] page errors: ${errors.slice(0, 8).join(' | ')}`);
      // The page's live view is one thing, what its store holds another: a reload reads the store, so both are reported.
      const liveView = (await chipOf(msg).count()) > 0 ? await chipOf(msg).getAttribute('aria-label', { timeout: 5_000 }) : '(no chip)';
      await page.reload();
      await expect(statusOf(page)).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
      await page.getByRole('button', { name: new RegExp(`^${title}\\b`) }).click();
      await expect(msg).toBeVisible({ timeout: 30_000 });
      await pause(3_000);
      const reloaded = await readCounts(msg);
      const reloadEqual = JSON.stringify(nonZero(reloaded)) === JSON.stringify(want);

      const frames = proxy.reacts(viewer);
      const ids = frames.flatMap((f) => (f.ops ?? []).map((o) => o.id));
      const wire: Record<string, number> = {};
      for (const o of new Map(frames.flatMap((f) => f.ops ?? []).map((o) => [o.id, o])).values()) if (o.op === 'add' && o.emoji) wire[o.emoji] = (wire[o.emoji] ?? 0) + 1;
      const perSec = maxInRollingWindow(frames.map((f) => f.at), 1000);
      const mode = clientMode();
      const rate = clicks / (spamMs / 1000);

      // req-per-sec: the OKR says <= 2 requests a second. The sender's flush (300 ms when waived on 1 Dec, 500 ms now) makes ~2-3 a second; the user accepted that on 1 Dec,
      // so the failure is recorded as it is and annotated, and this spec does not turn red for it.
      const reqStatus = perSec <= REQ_MAX ? 'pass' : 'fail';
      recordCheck({
        row: 'spam', name: 'req-per-sec', tier: 'playwright',
        measured: `${mode}; max ${perSec} REACT frames in any rolling 1 s (${frames.length} frames, ${ids.length} ops sent, ${new Set(ids).size} distinct ids) for ${clicks} taps in ${(spamMs / 1000).toFixed(1)} s (${rate.toFixed(1)} taps/s)${reqStatus === 'fail' ? `; ${WAIVER}` : ''}`,
        threshold: `<= ${REQ_MAX} requests/s at ${TAPS_PER_SEC} taps/s`,
        value: perSec, unit: 'frames/s', samples: frames.length,
        status: reqStatus,
      });
      if (reqStatus === 'fail') test.info().annotations.push({ type: 'waived', description: `req-per-sec ${perSec}/s > ${REQ_MAX}: ${WAIVER}` });

      const equal = JSON.stringify(server) === JSON.stringify(want);
      const domEqual = JSON.stringify(nonZero(shown)) === JSON.stringify(want);
      recordCheck({
        row: 'spam', name: 'taps-counted', tier: 'playwright',
        measured: `${mode}; ${clicks} taps clicked, ledger ${JSON.stringify(want)}; server ${JSON.stringify(server)} (rev ${truth.rev}, caught up ${(settledMs / 1000).toFixed(1)} s after the last tap); page live view after settling: ${liveView}${domEqual ? '' : ' (DOES NOT show the server counts)'}; after a reload ${reloadEqual ? 'shows the server counts' : `shows ${JSON.stringify(nonZero(reloaded))}`}; wire ops ${JSON.stringify(wire)}`,
        threshold: 'server per-emoji counts == the net taps the model applied (none lost, none doubled)',
        value: Math.abs(Object.values(server).reduce((a, b) => a + b, 0) - wantTotal), unit: 'taps lost or doubled', samples: clicks,
        status: equal ? 'pass' : 'fail',
      });

      const fpsOk = measured.fps.length >= 9 && measured.minFps >= FPS_MIN && measured.longTasks === 0;
      const valid = clicks === BAR_TAPS && rate >= 18;
      recordCheck({
        row: 'spam', name: 'fps-during-spam', tier: 'playwright',
        measured: `${mode}; min ${measured.minFps} / p5 ${measured.p5Fps} fps over ${measured.fps.length} x 1 s [${measured.fps.join(', ')}]; ${measured.longTasks} long tasks > ${LONG_TASK_MS} ms (worst ${Math.round(measured.worstTaskMs)} ms); `
          + `probe control saw an injected 120 ms block; ${clicks} taps at ${rate.toFixed(1)}/s; plays started tap ${plays.tap}, big ${plays.big}${valid ? '' : '; NOT VALID: taps fewer or slower than 20/s'}`,
        threshold: `every 1 s rAF window >= ${FPS_MIN} fps and 0 long tasks > ${LONG_TASK_MS} ms during the spam`,
        value: measured.minFps, unit: 'fps', samples: measured.fps.length,
        status: !valid ? 'deferred' : fpsOk ? 'pass' : 'fail',
      });
      console.log(`[okr 2] ${mode}: max ${perSec} REACT frames/s; ledger ${JSON.stringify(want)} server ${JSON.stringify(server)}; min ${measured.minFps} fps [${measured.fps.join(', ')}], ${measured.longTasks} long tasks`);

      recordSeries('kr2-fps', measured.fps.map((fps, second) => ({ second: second + 1, fps })));
      await saveLiveSeries('kr2', proxy);

      expect(valid, `${clicks} taps at ${rate.toFixed(1)}/s`).toBe(true);
      expect(server, 'server counts per emoji').toEqual(want);
      expect(nonZero(shown), 'counts on the page').toEqual(want);
      expect(measured.longTasks, `long tasks > ${LONG_TASK_MS} ms`).toBe(0);
      expect(measured.minFps, 'lowest 1 s rAF window').toBeGreaterThanOrEqual(FPS_MIN);
     
    } finally {
      authorWire.close();
      await web.close();
      await proxy.close();
    }
  });
});
