import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { recordCheck } from '../../helpers/reaction/report';
import { recordSeries } from '../../helpers/reaction/series';
import {
  KEY_OF, LIVE_SKIP, barSettledAfterFirstTap, barStill, REACT_LABELS, WireDevice, accountName, addUsers, createGroup, everyMs, liveEnv, messageRows, nonZero,
  openBar, openLiveDevice, pause, pullTruth, readCounts, runId, startCsProxy, startLiveWeb,
} from './live';

// KR2, rate limit: the viewer taps one message 60 times a second for 4 s, three times the device's react rate (20/s, burst 40;
// the account limit is 60/s). The CS must refuse what is over budget with RATE_LIMITED and a retry_after_ms, the client must wait
// that long and resend the SAME batch (same op ids), and in the end the server must hold every tap exactly once. Everything is
// read where it happens: frames and answers at the chat server's door (a TCP proxy), counts from the core, the CS's own log line.
// Run: bash scripts/test-live.sh ui tests/e2e/reaction/live-ratelimit.spec.ts  (HEADED=1 opens a visible window)

const TAPS_PER_SEC = 60;
const STEP_MS = 1000 / TAPS_PER_SEC;
const TAPS = 240;
/** The device bucket refills at 20/s from a burst of 40: a rate this far above it must run the bucket dry. */
const MIN_RATE = 40;
/** Timers and the proxy's two clocks (answer seen, resend seen) may disagree by a few ms; never by a whole wait. */
const WAIT_SLACK_MS = 25;

const live = liveEnv();

test.describe('live KR2: reaction rate limit', () => {
  test.skip(!live, LIVE_SKIP);

  test('60 taps/s for 4 s: RATE_LIMITED with a wait, the client honours it, every tap lands once', async () => {
    test.setTimeout(240_000);
    const env = live!;
    const run = runId();
    const viewer = accountName(run, 'limited');
    const author = accountName(run, 'author');
    const other = accountName(run, 'member'); // a new group needs two members besides its creator
    const title = `okr-ratelimit-${run}`;
    addUsers(env, [viewer, author, other]);
    const conv = await createGroup(env, viewer, [author, other], title);
    const authorWire = await WireDevice.connect(env, author, 'author');
    const proxy = await startCsProxy(env);
    const web = await startLiveWeb(env, proxy, process.env.HEADED === '1');
    try {
      const body = `okr rate limit target ${run}`;
      const sent = await authorWire.send(conv, body);
      const msgId = sent?.server_id ?? 0;
      expect(msgId, 'the target message was not saved').toBeGreaterThan(0);

      const { page } = await openLiveDevice(web, env, viewer, title);
      const msg = messageRows(page).filter({ hasText: body });
      await expect(msg).toBeVisible({ timeout: 30_000 });

      const ledger: Record<string, number> = {};
      await openBar(page, msg);
      await barStill(page);
      const keys = Array.from({ length: TAPS }, () => KEY_OF[REACT_LABELS[Math.floor(Math.random() * REACT_LABELS.length)]!]!);
      const began = Date.now();
      let clicks = 0;
      await everyMs(TAPS, STEP_MS, async (i) => {
        const key = keys[i]!;
        // A reaction chip changes the row's height. Re-read the live icon bounds so every
        // timed pointer click continues to land on the key that the ledger records.
        const label = REACT_LABELS.find((item) => KEY_OF[item] === key)!;
        const box = await page.getByRole('menuitem', { name: label, exact: true }).boundingBox();
        if (!box) throw new Error(`the open bar has no ${label}`);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        if (i === 0) await barSettledAfterFirstTap(page);
        ledger[key] = (ledger[key] ?? 0) + 1;
        clicks += 1;
      });
      const tapMs = Date.now() - began;
      const rate = clicks / (tapMs / 1000);

      // Settle: the refused batches come back after their wait, so give the server time to reach the ledger's total.
      const want = nonZero(ledger);
      const wantTotal = Object.values(want).reduce((a, b) => a + b, 0);
      const total = (c: Record<string, number>) => Object.values(c).reduce((a, b) => a + b, 0);
      let truth = (await pullTruth(env, viewer, conv, [msgId])).get(msgId)!;
      const settleBy = Date.now() + 90_000;
      while (Date.now() < settleBy && total(truth.counts) < wantTotal) {
        await pause(500);
        truth = (await pullTruth(env, viewer, conv, [msgId])).get(msgId)!;
      }
      const settledMs = Date.now() - began - tapMs;
      await pause(2_000); // a doubled op would land after the total is first reached
      truth = (await pullTruth(env, viewer, conv, [msgId])).get(msgId)!;
      const server = nonZero(truth.counts);
      let shown = await readCounts(msg);
      const shownBy = Date.now() + 15_000;
      while (Date.now() < shownBy && JSON.stringify(nonZero(shown)) !== JSON.stringify(want)) {
        await pause(500);
        shown = await readCounts(msg).catch(() => shown);
      }

      // The wire: what the device sent and what it was told, in order.
      const frames = proxy.reacts(viewer);
      const answers = proxy.answers.filter((a) => a.user === viewer);
      const limited = answers.filter((a) => a.status === 'RATE_LIMITED');
      const opsSent = frames.flatMap((f) => (f.ops ?? []).map((o) => o.id));
      const distinct = new Set(opsSent).size;
      // After each RATE_LIMITED, the next REACT of this device must come no sooner than the wait it was given.
      const waits = limited.map((a) => {
        const next = frames.find((f) => f.at > a.at);
        return { asked: a.retryAfterMs ?? 0, waited: next ? next.at - a.at : null };
      });
      const early = waits.filter((w) => w.waited !== null && w.waited < w.asked - WAIT_SLACK_MS);
      const noWait = limited.filter((a) => !(a.retryAfterMs && a.retryAfterMs > 0)).length;

      // The CS's own account of it: react.batch lines of this conversation that it answered RATE_LIMITED, by bucket.
      const csLog = (() => { try { return readFileSync(join(process.cwd(), '.run/live/ui-cs.log'), 'utf8'); } catch { return ''; } })();
      const csLimited = csLog.split('\n').filter((l) => l.includes('react.batch') && l.includes(`conv=${conv} `) && l.includes('status=RATE_LIMITED'));
      const buckets: Record<string, number> = {};
      for (const l of csLimited) { const b = /bucket=(\S+)/.exec(l)?.[1] ?? '?'; buckets[b] = (buckets[b] ?? 0) + 1; }

      const equal = JSON.stringify(server) === JSON.stringify(want);
      const domEqual = JSON.stringify(nonZero(shown)) === JSON.stringify(want);
      const valid = clicks === TAPS && rate >= MIN_RATE;
      const pass = valid && limited.length > 0 && noWait === 0 && early.length === 0 && distinct === TAPS && equal && domEqual;
      const waitList = waits.map((w) => `${w.asked}->${w.waited ?? 'none'}`).join(', ');
      recordCheck({
        row: 'spam', name: 'rate-limited', tier: 'playwright',
        measured: `${clicks} taps at ${rate.toFixed(1)}/s (device limit 20/s, burst 40); ${frames.length} REACT frames, ${opsSent.length} ops sent, ${distinct} distinct ids; `
          + `${limited.length} RATE_LIMITED answer(s) of ${answers.length}, waits asked->taken ms [${waitList}]${early.length ? `, ${early.length} RESENT EARLY` : ''}; `
          + `CS log RATE_LIMITED by bucket ${JSON.stringify(buckets)}; server ${JSON.stringify(server)} vs ledger ${JSON.stringify(want)} (caught up ${(settledMs / 1000).toFixed(1)} s after the last tap); `
          + `page ${domEqual ? 'shows the server counts' : `shows ${JSON.stringify(nonZero(shown))}`}${valid ? '' : '; NOT VALID: taps fewer or slower than 40/s'}`,
        threshold: 'over budget -> RATE_LIMITED with retry_after_ms > 0; no resend before the wait; same op ids; server and page == ledger (none lost, none doubled)',
        value: limited.length, unit: 'RATE_LIMITED answers', samples: clicks,
        status: !valid ? 'deferred' : pass ? 'pass' : 'fail',
      });
      recordSeries('kr2-ratelimit', answers.map((a) => ({ t_ms: a.at - began, status: a.status, ids: a.ids, retry_after_ms: a.retryAfterMs ?? null })));
      console.log(`[okr 2 rate] ${rate.toFixed(1)} taps/s; ${limited.length} RATE_LIMITED; waits [${waitList}]; buckets ${JSON.stringify(buckets)}; server ${JSON.stringify(server)}`);

      expect(valid, `${clicks} taps at ${rate.toFixed(1)}/s`).toBe(true);
      expect(limited.length, 'RATE_LIMITED answers at 3x the device rate').toBeGreaterThan(0);
      expect(noWait, 'RATE_LIMITED answers without a retry_after_ms').toBe(0);
      expect(early, 'resends sent before the wait the server asked for').toEqual([]);
      expect(distinct, 'distinct op ids on the wire (a resend reuses its ids)').toBe(TAPS);
      expect(opsSent.length, 'ops on the wire, resends included').toBeGreaterThan(TAPS);
      expect(csLimited.length, 'react.batch RATE_LIMITED lines in the CS log').toBeGreaterThan(0);
      expect(server, 'server counts per emoji').toEqual(want);
      expect(nonZero(shown), 'counts on the page').toEqual(want);
    } finally {
      authorWire.close();
      await web.close();
      await proxy.close();
    }
  });
});
