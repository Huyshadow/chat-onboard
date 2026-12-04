import { expect, test } from '@playwright/test';
import { OBSERVE_BATCH_MS } from '../../../src/shared/observe/sink';
import { recordCheck } from '../../helpers/reaction/report';
import { recordSeries } from '../../helpers/reaction/series';
import { percentile } from '../../helpers/reaction/stats';
import {
  KEY_OF, LIVE_SKIP, readStoredReacts, barItem, REACT_LABELS, WireDevice, accountName, addUsers, createGroup, liveEnv, messageWith, nonZero, openBar, okrClient, openLiveDevice, clientMode, pause, pullTruth,
  readReacts, readTotals, runId, saveLiveSeries, startCsProxy, startLiveWeb, watchTotals, type TruthMsg, type WebDevice,
} from './live';

// OKR criterion 3 (multi-device): four web devices, four different people in one group, tap at once for 10 s on three shared
// messages (mostly one more of a random react, now and then "Remove my reactions"), through the real bar. A ledger of each person's
// intended net reactions is what the server's react log (folded) and every device's screen must equal once things are quiet (sim-convergence).
// Then the people take turns tapping a fourth message and the other screens are watched for the new count (p95-convergence, >= 60 samples).
// Run: bash scripts/test-live.sh ui tests/e2e/reaction/live-sync.spec.ts  (HEADED=1 opens visible windows)

const DEVICES = 4;
const SIM_SECONDS = 10;
// OKR_CLEAR_SHARE=0 takes the "remove my reactions" taps out (to tell a merge problem from a plain loss when a run differs).
const CLEAR_SHARE = Number(process.env.OKR_CLEAR_SHARE ?? 0.1);
const SHARED = 3;
const SAMPLE_TAPS = 24;
const P95_MAX_MS = 1_000;
const SAMPLE_TIMEOUT_MS = 6_000;

const live = liveEnv();

/** Per person, per message: the reacts they intend to have on it and how many of each. */
type Ledger = Map<string, Map<number, Record<string, number>>>;
const sumLedger = (ledger: Ledger, msg: number): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const per of ledger.values()) for (const [k, n] of Object.entries(per.get(msg) ?? {})) out[k] = (out[k] ?? 0) + n;
  return nonZero(out);
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const short = (user: string) => user.split('-')[0]!;

test.describe('live OKR 3: reactions across devices', () => {
  test.skip(!live, LIVE_SKIP);

  test('four devices tap at once: no lost or doubled reaction, every screen equals the server, and the p95 of tap to count is within 1 s', async () => {
    test.setTimeout(420_000);
    const env = live!;
    const run = runId();
    const people = Array.from({ length: DEVICES }, (_, i) => accountName(run, `dev${i + 1}`));
    const author = accountName(run, 'author');
    const title = `okr-sync-${run}`;
    addUsers(env, [...people, author]);
    const conv = await createGroup(env, people[0]!, [...people.slice(1), author], title);
    const authorWire = await WireDevice.connect(env, author, 'author');
    const proxy = await startCsProxy(env);
    const web = await startLiveWeb(env, proxy, process.env.HEADED === '1');
    try {
      // The messages: SHARED for the simulation, one more for the latency samples.
      const bodies = Array.from({ length: SHARED + 1 }, (_, i) => `okr sync ${i + 1} ${run}`);
      const ids: number[] = [];
      for (const body of bodies) {
        const ack = await authorWire.send(conv, body);
        expect(ack?.server_id, `${body} was not saved`).toBeGreaterThan(0);
        ids.push(ack!.server_id!);
      }
      const shared = ids.slice(0, SHARED);
      const devices: WebDevice[] = [];
      for (const user of people) devices.push(await openLiveDevice(web, env, user, title));
      for (const d of devices) for (const body of bodies) await expect(messageWith(d.page, body)).toBeVisible({ timeout: 30_000 });
      const mode = clientMode();

      // ---- sim-convergence ----
      const ledger: Ledger = new Map(people.map((u) => [u, new Map(shared.map((m) => [m, {}]))]));
      const stats = { taps: 0, clears: 0, skipped: 0 };
      const tapper = async (d: WebDevice) => {
        const mine = ledger.get(d.user)!;
        const until = Date.now() + SIM_SECONDS * 1000;
        while (Date.now() < until) {
          const slot = Math.floor(Math.random() * SHARED);
          const msg = messageWith(d.page, bodies[slot]!);
          const have = Object.keys(mine.get(ids[slot]!)!).length > 0;
          try {
            await openBar(d.page, msg);
            if (have && Math.random() < CLEAR_SHARE) {
              await msg.getByRole('menuitem', { name: 'Remove my reactions' }).click({ timeout: 3_000 });
              mine.set(ids[slot]!, {});
              stats.clears += 1;
            } else {
              const label = REACT_LABELS[Math.floor(Math.random() * REACT_LABELS.length)]!;
              await barItem(msg, label).click({ timeout: 3_000 });
              const per = mine.get(ids[slot]!)!;
              per[KEY_OF[label]!] = (per[KEY_OF[label]!] ?? 0) + 1;
              stats.taps += 1;
            }
          } catch {
            stats.skipped += 1;
          }
        }
      };
      await Promise.all(devices.map(tapper));
      const simEnd = Date.now();
      const sentBy = (u: string) => proxy.reacts(u);
      console.log(`[okr 3] after the taps: ${people.map((u) => `${short(u)} sent ${sentBy(u).length} REACT frames / ${new Set(sentBy(u).flatMap((f) => (f.ops ?? []).map((o) => o.id))).size} ops, answers ${JSON.stringify(proxy.answers.filter((a) => a.user === u).reduce<Record<string, number>>((m, a) => ({ ...m, [a.status]: (m[a.status] ?? 0) + 1 }), {}))}`).join('; ')}`);

      // Quiet: wait until the server holds what the ledger says (a tap that is still on its way, or backing off, gets its time).
      const want = (msg: number) => sumLedger(ledger, msg);
      const ledgerMatchesServer = (t: Map<number, TruthMsg>) => shared.every((m) => same(nonZero(t.get(m)!.counts), want(m)));
      let truth = await pullTruth(env, people[0]!, conv, shared);
      for (const by = Date.now() + 45_000; Date.now() < by && !ledgerMatchesServer(truth);) {
        await pause(1_000);
        truth = await pullTruth(env, people[0]!, conv, shared);
      }
      const quietMs = Date.now() - simEnd;
      await pause(2_000);
      truth = await pullTruth(env, people[0]!, conv, shared);

      // Lost and doubled reactions: the ledger against the server, per message and react.
      const lost: string[] = [];
      const doubled: string[] = [];
      for (const [slot, msg] of shared.entries()) {
        const got = nonZero(truth.get(msg)!.counts);
        const exp = want(msg);
        for (const k of new Set([...Object.keys(got), ...Object.keys(exp)])) {
          const diff = (exp[k] ?? 0) - (got[k] ?? 0);
          if (diff > 0) lost.push(`msg${slot + 1} ${k} -${diff}`);
          if (diff < 0) doubled.push(`msg${slot + 1} ${k} +${-diff}`);
        }
      }
      // What each person has on each message: the server's against the ledger's.
      const wrongMine: string[] = [];
      const mineOf = new Map<string, Map<number, string[]>>();
      for (const user of people) {
        const t = await pullTruth(env, user, conv, shared);
        mineOf.set(user, new Map(shared.map((m) => [m, t.get(m)!.mine])));
        for (const [slot, m] of shared.entries()) {
          const exp = Object.keys(ledger.get(user)!.get(m)!).sort();
          if (!same(exp, t.get(m)!.mine)) wrongMine.push(`${short(user)} msg${slot + 1} server ${JSON.stringify(t.get(m)!.mine)} vs ledger ${JSON.stringify(exp)}`);
        }
      }

      // Every screen against the server: counts per react and the person's own reacts. A screen gets 20 s to catch up.
      const screens: string[] = [];
      const screenStarted = Date.now();
      for (const d of devices) {
        for (const [slot, m] of shared.entries()) {
          const row = messageWith(d.page, bodies[slot]!);
          let seen = await readReacts(d.page, row).catch(() => ({ counts: {} as Record<string, number>, mine: ['?'] }));
          const expCounts = nonZero(truth.get(m)!.counts);
          const expMine = mineOf.get(d.user)!.get(m)!;
          for (const by = Date.now() + 20_000; Date.now() < by && !(same(nonZero(seen.counts), expCounts) && same(seen.mine, expMine));) {
            await pause(500);
            seen = await readReacts(d.page, row).catch(() => seen);
          }
          if (!same(nonZero(seen.counts), expCounts)) screens.push(`${short(d.user)} msg${slot + 1} counts ${JSON.stringify(nonZero(seen.counts))} vs server ${JSON.stringify(expCounts)}`);
          if (!same(seen.mine, expMine)) screens.push(`${short(d.user)} msg${slot + 1} mine ${JSON.stringify(seen.mine)} vs server ${JSON.stringify(expMine)}`);
        }
      }
      const screenMs = Date.now() - screenStarted;
      // Why a screen stayed behind: per stale device and message, what it was TOLD (SIGNAL seqs), what its log pulls ANSWERED (pulls whose rows name the
      // message, their status). The newest seq anyone was told of is the seq the screen should have reached.
      for (const s of screens) {
        const [who, slotName] = s.split(' ');
        const d = devices.find((x) => short(x.user) === who);
        const slot = Number(slotName?.replace('msg', '')) - 1;
        if (!d || !(slot >= 0)) continue;
        const m = shared[slot]!;
        // One timeline of this device and message, ms against the end of the taps: SIG<seq> = told, ACK<seq> = its own write answered
        // (its seq), PULL<seq> = a log pull whose rows named it (the newest seq it carried for it).
        const events: { at: number; text: string }[] = [
          ...proxy.signals.filter((g) => g.user === d.user).flatMap((g) => g.msgs.filter((x) => x.msg === m).map((x) => ({ at: g.at, text: `SIG${x.rev}` }))),
          ...proxy.answers.filter((a) => a.user === d.user).flatMap((a) => (a.msgs ?? []).filter((x) => x.msg === m).map((x) => ({ at: a.at, text: `ACK${x.rev}` }))),
          ...d.pulls.filter((p) => p.answered.some((x) => x.msg === m) || p.status !== 200).map((p) => ({ at: p.at, text: p.status !== 200 ? `PULL-${p.status}` : `PULL${p.answered.find((x) => x.msg === m)?.rev ?? 'none'}` })),
        ].sort((a, b) => a.at - b.at);
        const newestAnyone = Math.max(0, ...proxy.signals.flatMap((g) => g.msgs.filter((x) => x.msg === m).map((x) => x.rev)), ...proxy.answers.flatMap((a) => (a.msgs ?? []).filter((x) => x.msg === m).map((x) => x.rev)));
        const stored = await readStoredReacts(d.page, m, d.user);
        console.log(`[okr 3 trace] ${s.slice(0, 48)} | newest rev anywhere ${newestAnyone}; STORE rev ${stored?.rev ?? '?'} counts ${JSON.stringify(stored ? nonZero(stored.counts) : null)} mine ${JSON.stringify(stored?.mine)} vs SERVER counts ${JSON.stringify(nonZero(truth.get(m)!.counts))} mine ${JSON.stringify(mineOf.get(d.user)!.get(m))}; ${events.length} events, last 12: ${events.slice(-12).map((e) => `${e.at - simEnd >= 0 ? '+' : ''}${e.at - simEnd} ${e.text}`).join(' | ')}`);
      }
      console.log(`[okr 3] when quiet: ${people.map((u) => `${short(u)} sent ${sentBy(u).length} frames / ${new Set(sentBy(u).flatMap((f) => (f.ops ?? []).map((o) => o.id))).size} ops, answers ${JSON.stringify(proxy.answers.filter((a) => a.user === u).reduce<Record<string, number>>((m, a) => ({ ...m, [a.status]: (m[a.status] ?? 0) + 1 }), {}))} (last ${JSON.stringify(proxy.answers.filter((a) => a.user === u).at(-1))})`).join('; ')}; page errors: ${devices.flatMap((d) => d.errors).slice(0, 5).join(' | ')}`);
      const total = shared.reduce((n, m) => n + Object.values(want(m)).reduce((a, b) => a + b, 0), 0);
      const simOk = lost.length === 0 && doubled.length === 0 && wrongMine.length === 0 && screens.length === 0;
      recordCheck({
        row: 'sync', name: 'sim-convergence', tier: 'playwright',
        measured: `${mode}; ${DEVICES} devices, ${SIM_SECONDS} s, ${stats.taps} taps + ${stats.clears} "remove my reactions" (${stats.skipped} attempts skipped), ledger holds ${total} reactions on ${SHARED} messages; `
          + `server caught up ${(quietMs / 1000).toFixed(1)} s after the last tap; lost ${lost.length ? lost.join(', ') : 'none'}; doubled ${doubled.length ? doubled.join(', ') : 'none'}; `
          + `server mine != ledger: ${wrongMine.length ? wrongMine.join('; ') : 'none'}; `
          + `screens != server after ${(screenMs / 1000).toFixed(0)} s: ${screens.length ? `${screens.slice(0, 8).join('; ')}${screens.length > 8 ? `; +${screens.length - 8} more` : ''}` : 'none'} (${DEVICES * SHARED} device x message pairs read)`,
        threshold: 'after quiescence every device shows the server counts and its own reacts; no reaction lost or doubled against the ledger',
        value: lost.length + doubled.length + wrongMine.length + screens.length, unit: 'differences', samples: stats.taps + stats.clears,
        status: simOk ? 'pass' : 'fail',
      });
      console.log(`[okr 3] sim: ${stats.taps} taps, ${stats.clears} clears; lost ${lost.length}, doubled ${doubled.length}, wrong mine ${wrongMine.length}, screen differences ${screens.length}`);

      // ---- p95-convergence ----
      // One tap at a time on the fourth message, the tapper rotating; every other device is a receiver, so one tap gives three samples.
      // The click is stamped in the tapper's page and the count's arrival in the receiver's page, both with Date.now() of this machine.
      const target = bodies[SHARED]!;
      const targetId = ids[SHARED]!;
      for (const d of devices) {
        await watchTotals(d.page, target);
        await d.page.evaluate(() => {
          const w = window as unknown as { __okrClicks: number[] };
          w.__okrClicks = [];
          document.addEventListener('click', (e) => { if ((e.target as Element | null)?.closest('[role=menuitem]')) w.__okrClicks.push(Date.now()); }, true);
        });
      }
      const latencies: number[] = [];
      const timedOut: string[] = [];
      const samples: { from: string; to: WebDevice; clickedAt: number; seenAt: number }[] = [];
      // kr3-legs: one row per (tap, receiver) sample; kr3-trace: one row per tap with the receivers' arrival times.
      const legRows: object[] = [];
      const trace: object[] = [];
      for (let k = 0; k < SAMPLE_TAPS; k += 1) {
        const from = devices[k % DEVICES]!;
        const expected = String(k + 1);
        const row = messageWith(from.page, target);
        await openBar(from.page, row);
        await barItem(row, REACT_LABELS[k % REACT_LABELS.length]!).click({ timeout: 4_000 });
        const clickedAt = await from.page.evaluate(() => (window as unknown as { __okrClicks: number[] }).__okrClicks.at(-1)!);
        const arrivals: Record<string, number | null> = {};
        await Promise.all(devices.filter((d) => d !== from).map(async (to) => {
          let at: number | undefined;
          for (const by = Date.now() + SAMPLE_TIMEOUT_MS; Date.now() < by && at === undefined;) {
            at = (await readTotals(to.page)).find((p) => p.v === expected && p.t >= clickedAt)?.t;
            if (at === undefined) await pause(20);
          }
          if (at === undefined) { timedOut.push(`${short(to.user)} tap ${k + 1}`); latencies.push(SAMPLE_TIMEOUT_MS); } else { latencies.push(at - clickedAt); samples.push({ from: from.user, to, clickedAt, seenAt: at }); }
          arrivals[short(to.user)] = at ?? null;
          legRows.push({ tap: k + 1, msg: targetId, from: short(from.user), to: short(to.user), label: REACT_LABELS[k % REACT_LABELS.length], clicked_at: clickedAt, seen_at: at ?? null, latency_ms: at === undefined ? SAMPLE_TIMEOUT_MS : at - clickedAt, timed_out: at === undefined });
        }));
        trace.push({ tap: k + 1, msg: targetId, from: short(from.user), label: REACT_LABELS[k % REACT_LABELS.length], clicked_at: clickedAt, seen_at: arrivals });
        await pause(500);
      }
      // Where the time goes, per sample: click -> REACT leaves the bridge -> SIGNAL reaches the receiver's socket -> the receiver's pull
      // answered -> the count is on its screen. Every stamp is Date.now() of this machine (the proxy, the browser's request log, the page).
      const legs: Record<'send' | 'server' | 'pull' | 'draw', number[]> = { send: [], server: [], pull: [], draw: [] };
      for (const x of samples) {
        const sent = proxy.reacts(x.from).find((f) => f.at >= x.clickedAt - 20 && (f.ops ?? []).some((o) => o.msg === targetId));
        const sig = proxy.signals.find((g) => g.user === x.to.user && g.at >= x.clickedAt && g.msgs.some((o) => o.msg === targetId));
        const pulled = sig && x.to.pulls.find((p) => p.at >= sig.at && p.answered.some((o) => o.msg === targetId));
        if (!sent || !sig || !pulled) continue;
        legs.send.push(sent.at - x.clickedAt); legs.server.push(sig.at - sent.at); legs.pull.push(pulled.at - sig.at); legs.draw.push(x.seenAt - pulled.at);
      }
      // The desktop app pulls from its main process, which no page request log sees: no sample has a pull leg there, so nothing is traced.
      console.log(legs.send.length === 0
        ? `[okr 3 legs] 0/${samples.length} samples traced (${okrClient() === 'desktop' ? 'the desktop app pulls from its main process: no page trace' : 'no sample had a SIGNAL and a pull'})`
        : `[okr 3 legs] ${legs.send.length}/${samples.length} samples traced; p50 / p95 ms: ${(Object.keys(legs) as (keyof typeof legs)[]).map((k) => `${k} ${Math.round(percentile(legs[k], 50))} / ${Math.round(percentile(legs[k], 95))}`).join(', ')}`);
      const finalTruth = (await pullTruth(env, people[0]!, conv, [targetId])).get(targetId)!;
      const finalTotal = Object.values(finalTruth.counts).reduce((a, b) => a + b, 0);
      const p95 = percentile(latencies, 95);
      const p50 = percentile(latencies, 50);
      const sorted = [...latencies].sort((a, b) => a - b);
      const enough = latencies.length >= 60;
      recordCheck({
        row: 'sync', name: 'p95-convergence', tier: 'playwright',
        measured: `${mode}; ${latencies.length} samples (${SAMPLE_TAPS} taps x ${DEVICES - 1} receivers): p50 ${Math.round(p50)} ms, p95 ${Math.round(p95)} ms, min ${Math.round(sorted[0]!)} ms, max ${Math.round(sorted.at(-1)!)} ms; `
          + `${timedOut.length} not seen within ${SAMPLE_TIMEOUT_MS} ms (counted as ${SAMPLE_TIMEOUT_MS} ms)${timedOut.length ? `: ${timedOut.slice(0, 5).join(', ')}` : ''}; server holds ${finalTotal}/${SAMPLE_TAPS} taps on the message`,
        threshold: `p95 <= ${P95_MAX_MS} ms over >= 60 samples`,
        value: Math.round(p95), unit: 'ms', samples: latencies.length,
        status: !enough ? 'deferred' : p95 <= P95_MAX_MS ? 'pass' : 'fail',
      });
      recordSeries('kr3-legs', legRows);
      recordSeries('kr3-trace', trace);
      await saveLiveSeries('kr3', proxy);
      console.log(`[okr 3] p95: ${latencies.length} samples, p50 ${Math.round(p50)} ms, p95 ${Math.round(p95)} ms, max ${Math.round(sorted.at(-1)!)} ms; timed out ${timedOut.length}; server total ${finalTotal}`);

      expect(lost, 'reactions lost').toEqual([]);
      expect(doubled, 'reactions doubled').toEqual([]);
      expect(wrongMine, 'server mine against the ledger').toEqual([]);
      expect(screens, 'screens against the server').toEqual([]);
      expect(enough, 'samples').toBe(true);
      expect(p95, 'p95 ms').toBeLessThanOrEqual(P95_MAX_MS);
      expect(finalTotal, 'taps on the sampled message').toBe(SAMPLE_TAPS);
      // The last measured tap can paint before its buffered ACK reaches the collector.
      if (process.env.CHAT_OBSERVE_URL) await pause(OBSERVE_BATCH_MS);
    } finally {
      authorWire.close();
      await web.close();
      await proxy.close();
    }
  });
});
