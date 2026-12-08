import { expect, test } from '@playwright/test';
import { recordCheck } from '../../helpers/reaction/report';
import { recordSeries } from '../../helpers/reaction/series';
import { LIVE_SKIP, LONG_TASK_MS, accountName, liveEnv, messageRows, nonZero, probeControl, readWindow, runId } from './live';
import {
  KEYS, O2oWire, chipCounts, clockOffset, o2oWorld, o2oClient, openO2oDevice, pick, plain, playsOn, readPlayLog, reopen, wait, waitForCounts, waitOnline,
  type O2oDevice,
} from './live-o2o';

// OKR criterion 4 (O2O): device C goes offline while A and B react, then reconnects. C wrote the 12 messages (from another device):
// only a message's author plays the reactions of others (spec 5.6), so the replay check needs C to be the author.
//   Round 1 (24 reactions by A and B while C is away: the criterion's ">= 20"):
//     e2e-catchup          C's chips show the server's counts within CATCHUP_MS of the link coming back; 0 long tasks > 50 ms and >= 50 fps meanwhile.
//     no-replay-animation  what C already played does not play again; a message nobody touched while C was away does not play at all on the
//                          catch-up; a changed message plays at most once (R5: the emoji that went up, at its newest seq); a reload replays
//                          nothing. Controls: live reactions must play (before the outage and after the catch-up), or "0 plays" means nothing.
//   Round 2 (100 more reactions while C is away again):
//     sim-catchup          after both catch-ups every chip equals the server and the server holds every op once.
// "Offline" is the gate in front of the chat socket cut and the core's HTTP calls failing (Chromium's offline emulation leaves an open
// WebSocket up). Run: bash scripts/okr-b.sh o2o   (HEADED=1 opens a visible window; OKR_O2O_FAKE=1 runs it on the protocol-v11
// fake server to develop the spec: nothing is recorded then)

const MESSAGES = 12;
const PRE_OPS = 7;
const ROUND1_OPS = 24;
const ROUND2_OPS = Number(process.env.OKR_O2O_BULK_OPS ?? 100);
const CATCHUP_MS = 5_000;
const ROUND2_WAIT_MS = 40_000;
const FPS_MIN = 50;
const LIVE = liveEnv() !== null;

test.describe('live OKR 4: O2O catch-up', () => {
  test.skip(!LIVE && process.env.OKR_O2O_FAKE !== '1', LIVE_SKIP);

  test('C offline while A and B react: counts, speed, no replay', async () => {
    test.setTimeout(420_000);
    const world = (await o2oWorld())!;
    const record = (check: Parameters<typeof recordCheck>[0]) => {
      console.log(`[okr o2o] ${check.name} ${check.status}: ${check.measured}`);
      if (LIVE) recordCheck(check);
    };
    const run = runId();
    const [c, a, b] = ['viewer', 'alice', 'bob'].map((role) => accountName(run, role)) as [string, string, string];
    const title = `okr-o2o-${run}`;
    world.addUsers([c, a, b]);
    const { conv, rail } = await world.group(c, [a, b], title);
    const wireC = await O2oWire.connect(world, c, 'wire-c');
    const wireA = await O2oWire.connect(world, a, 'wire-a');
    const wireB = await O2oWire.connect(world, b, 'wire-b');
    const bodies = Array.from({ length: MESSAGES }, (_, i) => `okr o2o m${String(i + 1).padStart(2, '0')} ${run}`);
    const ids: number[] = [];
    for (const body of bodies) {
      const ack = await wireC.send(conv, body);
      expect(ack?.server_id, `the message "${body}" was not saved`).toBeGreaterThan(0);
      ids.push(ack!.server_id!);
    }
    const dev: O2oDevice & { web: { close(): Promise<void> } } = await openO2oDevice(world, c, rail, process.env.HEADED === '1');
    try {
      const { page } = dev;
      // The core's answers to C's log pulls, by status (the web bridge relays them).
      const pullStatus: { at: number; status: number }[] = [];
      page.on('response', (r) => { if (new URL(r.url()).pathname === '/api/reacts/log' && r.request().method() === 'GET') pullStatus.push({ at: Date.now(), status: r.status() }); });
      for (const body of bodies) await expect(messageRows(page).filter({ hasText: body })).toHaveCount(1, { timeout: 30_000 });
      const expectedNow = async () => {
        const truth = await world.truth(c, conv, ids);
        return bodies.map((body, i) => ({ body, counts: nonZero(truth.get(ids[i]!)!.counts) }));
      };
      const total = (list: { counts: Record<string, number> }[]) => list.reduce((n, e) => n + Object.values(e.counts).reduce((x, y) => x + y, 0), 0);

      // C is online and sees the first reactions live (and plays them).
      let ops = 0;
      const react = async (wire: O2oWire, i: number, key: string) => { await wire.react(conv, ids[i]!, key); ops += 1; };
      await react(wireA, 0, 'like'); await react(wireA, 1, 'heart'); await react(wireA, 2, 'haha'); await react(wireA, 3, 'wow');
      await react(wireB, 0, 'sad'); await react(wireB, 1, 'angry'); await react(wireB, 2, 'like');
      expect(ops).toBe(PRE_OPS);
      expect(await waitForCounts(page, (await expectedNow()).slice(0, 4), 20_000), 'C did not show the first reactions live').not.toBeNull();
      await wait(1500);
      const preLog = await readPlayLog(page);
      const prePlays = preLog.filter((p) => p.kind === 'pill').length;
      const preShown = preLog.filter((p) => p.kind === 'shown').length;

      /** One outage: C is cut off, A and B make `count` reactions on messages 3..12 (1 and 2 are left alone), the link comes back. */
      const outage = async (count: number, waitMs: number) => {
        await dev.goOffline();
        const touched = new Set<number>();
        for (let n = 0; n < count; n += 1) {
          // The first 20 ops visit messages 3..12 in turn (each is changed), the rest are random.
          const i = n < 2 * (MESSAGES - 2) ? 2 + (n % (MESSAGES - 2)) : 2 + Math.floor(Math.random() * (MESSAGES - 2));
          touched.add(i);
          await react(n % 2 === 0 ? wireA : wireB, i, pick(KEYS));
          await wait(50);
        }
        const expected = await expectedNow();
        // C still shows the old state: the catch-up has something to do.
        const stale = (await Promise.all(bodies.map((body) => chipCounts(page, body)))).map((got, i) => (got && JSON.stringify(plain(got)) === JSON.stringify(expected[i]!.counts)) ? i : -1).filter((i) => i >= 0);
        const answerBytes = await world.pullBytes(c, conv);
        const pullsFrom = pullStatus.length;
        const restoreWall = await dev.goOnline();
        const offset = await clockOffset(page);
        const [onlineWall, correctWall] = await Promise.all([waitOnline(page, waitMs), waitForCounts(page, expected, waitMs)]);
        return { touched, expected, stale, answerBytes, restoreWall, offset, onlineWall, correctWall, pulls: pullStatus.slice(pullsFrom) };
      };

      // ---- round 1 ----
      const r1 = await outage(ROUND1_OPS, 60_000);
      // C still showed the old state while offline: only the two untouched messages already equal the server.
      expect(r1.stale, 'messages C already showed correctly while offline (only the 2 untouched ones may)').toEqual([0, 1]);
      const correctMs = r1.correctWall === null ? null : r1.correctWall - r1.restoreWall;
      const onlineMs = r1.onlineWall === null ? null : r1.onlineWall - r1.restoreWall;
      const startPage = r1.restoreWall - r1.offset;
      const endPage = Math.max((r1.correctWall ?? r1.restoreWall + 20_000) - r1.offset + 1000, startPage + 3000);
      const spare = endPage - (await page.evaluate(() => performance.now()));
      if (spare > 0) await wait(spare + 200);
      const win = await readWindow(page, startPage, endPage);
      await wait(2500);
      const after1 = await expectedNow();
      const mismatch1: string[] = [];
      for (const [i, body] of bodies.entries()) {
        const got = await chipCounts(page, body);
        if (JSON.stringify(got && plain(got)) !== JSON.stringify(after1[i]!.counts)) mismatch1.push(`m${i + 1}: C ${JSON.stringify(got)} vs server ${JSON.stringify(after1[i]!.counts)}`);
      }
      const serverTotal1 = total(r1.expected);
      const lostOrDup1 = total(after1) - ops;

      // plays: during the catch-up, then a live control, then a reload
      const log = await readPlayLog(page);
      const caught = log.filter((p) => p.wall >= r1.restoreWall && p.kind === 'pill');
      const caughtHosts = log.filter((p) => p.wall >= r1.restoreWall && p.kind === 'host').length;
      const per = bodies.map((body) => playsOn(caught, body).length);
      const untouchedPlays = per[0]! + per[1]!;
      const maxPer = Math.max(...per);
      const onTouched = [...r1.touched].reduce((n, i) => n + per[i]!, 0);
      // A received play waits until its pill is half seen. The catch-up's new chips make the rows taller, and in the desktop
      // window (1100 x 720) message 2's pill can end up just above the thread's top: bring it into view first.
      await messageRows(page).filter({ hasText: bodies[1]! }).locator('button.chat-react-chip').first().scrollIntoViewIfNeeded();
      await wireA.react(conv, ids[1]!, 'wow');
      ops += 1;
      const controlAt = Date.now();
      let controlPlays = 0;
      for (let t = 0; t < 40 && controlPlays === 0; t += 1) {
        await wait(250);
        controlPlays = playsOn((await readPlayLog(page)).filter((p) => p.wall >= controlAt), bodies[1]!).length;
      }
      await wait(1500);
      await page.reload();
      await expect(dev.status).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
      await reopen(page, rail);
      const reloaded = await waitForCounts(page, await expectedNow(), 30_000);
      await wait(3000);
      const afterReload = (await readPlayLog(page)).filter((p) => p.kind === 'pill' || p.kind === 'host');
      const longControl = await probeControl(page);

      const mode = `${o2oClient()}, ${world.kind} stack`;
      const pull503 = r1.pulls.filter((p) => p.status !== 200).length;
      // e2e-catchup
      const fpsOk = win.fps.length >= 3 && win.minFps >= FPS_MIN;
      record({
        row: 'o2o', name: 'e2e-catchup', tier: 'playwright',
        measured: `${mode}: ${ROUND1_OPS} reactions by 2 devices while C was offline; link back -> correct counts on ${MESSAGES} messages in ${correctMs ?? 'never (60 s)'} ms (online again after ${onlineMs ?? 'never'} ms; `
          + `pull answers after the link came back: ${r1.pulls.map((p) => p.status).join(',') || 'none'}; the core's answer to the first log page from seq 0 is ${r1.answerBytes} bytes); during the window `
          + `${win.longTasks} long tasks > ${LONG_TASK_MS} ms (worst ${Math.round(win.worstTaskMs)} ms), rAF min ${win.minFps} / p5 ${win.p5Fps} fps over ${win.fps.length} x 1 s [${win.fps.join(', ')}]; `
          + `long-task observer control ${longControl ? 'saw a 120 ms block' : 'DID NOT see a 120 ms block'}`,
        threshold: `C shows the server's counts within ${CATCHUP_MS} ms of the link coming back, 0 long tasks > ${LONG_TASK_MS} ms, every 1 s window >= ${FPS_MIN} fps`,
        ...(correctMs !== null && { value: correctMs }), unit: 'ms', samples: ROUND1_OPS,
        status: correctMs !== null && correctMs <= CATCHUP_MS && win.longTasks === 0 && fpsOk && longControl ? 'pass' : 'fail',
      });
      // no-replay-animation
      const controlled = prePlays > 0 && controlPlays > 0;
      const clean = untouchedPlays === 0 && maxPer <= 1 && afterReload.length === 0 && reloaded !== null;
      record({
        row: 'o2o', name: 'no-replay-animation', tier: 'playwright',
        measured: `${mode}: plays before going offline ${prePlays} on pills (${preShown} surfaces shown); during the catch-up: ${caught.length} pill plays in total (${caughtHosts} play surfaces mounted), ${untouchedPlays} on the 2 messages nobody touched while C was away, `
          + `${onTouched} on the ${r1.touched.size} changed messages (max ${maxPer} per message); live control after the catch-up: ${controlPlays} play(s) on the message reacted live; `
          + `after a reload with ${MESSAGES} reacted messages on screen: ${afterReload.length} plays${reloaded === null ? ' (the counts did not come back after the reload either)' : ''}`,
        threshold: 'untouched messages play 0 times on the catch-up, no message plays more than once, a reload plays 0; controls: live reactions do play (before the outage and after the catch-up)',
        value: caught.length, unit: 'catch-up plays', samples: MESSAGES,
        status: !controlled ? 'deferred' : clean ? 'pass' : 'fail',
      });
      if (!controlled) console.log(`[okr o2o] no-replay-animation unmeasurable: prePlays=${prePlays} controlPlays=${controlPlays} (no animation ran, are the reaction assets built? pnpm assets:reactions)`);

      // ---- round 2: the bulk outage, then the verdict of sim-catchup ----
      const r2 = await outage(ROUND2_OPS, ROUND2_WAIT_MS);
      await wait(2500);
      const after2 = await expectedNow();
      const mismatch2: string[] = [];
      for (const [i, body] of bodies.entries()) {
        const got = await chipCounts(page, body);
        if (JSON.stringify(got && plain(got)) !== JSON.stringify(after2[i]!.counts)) mismatch2.push(`m${i + 1}: C ${JSON.stringify(got)} vs server ${JSON.stringify(after2[i]!.counts)}`);
      }
      const lostOrDup2 = total(after2) - ops;
      const status2 = r2.pulls.map((p) => p.status);
      const converged2Ms = r2.correctWall === null ? null : r2.correctWall - r2.restoreWall;
      record({
        row: 'o2o', name: 'sim-catchup', tier: 'playwright',
        measured: `${mode}: round 1 (${ROUND1_OPS} reactions while C was away): ${MESSAGES - mismatch1.length}/${MESSAGES} chips equal the server (${mismatch1.length === 0 ? 'no mismatch' : mismatch1.join('; ')}), server total ${serverTotal1}, ${lostOrDup1 === 0 ? 'none lost, none doubled' : `difference ${lostOrDup1}`}; `
          + `round 2 (${ROUND2_OPS} more while C was away again): ${MESSAGES - mismatch2.length}/${MESSAGES} chips equal the server after ${converged2Ms === null ? `${ROUND2_WAIT_MS} ms without converging` : `${converged2Ms} ms`}`
          + `${mismatch2.length === 0 ? '' : ` (${mismatch2.slice(0, 3).join('; ')}${mismatch2.length > 3 ? '; ...' : ''})`}, ${lostOrDup2 === 0 ? 'server holds every op once' : `server minus ops sent: ${lostOrDup2}`}; `
          + `pull answers after the link came back: ${status2.join(',') || 'none'}, the core's answer to the first log page from seq 0 is ${r2.answerBytes} bytes (a page is at most 500 rows)`,
        threshold: "C's counts equal the server's on every message after each catch-up; no reaction lost or doubled",
        value: mismatch1.length + mismatch2.length + Math.abs(lostOrDup1) + Math.abs(lostOrDup2), unit: 'differences', samples: ops,
        status: mismatch1.length === 0 && mismatch2.length === 0 && lostOrDup1 === 0 && lostOrDup2 === 0 && serverTotal1 === total(r1.expected) ? 'pass' : 'fail',
      });

      if (LIVE) {
        recordSeries('kr4-pulls', pullStatus.map((p) => ({ at: p.at, status: p.status })));
        recordSeries('kr4-fps', win.fps.map((fps, second) => ({ second: second + 1, fps })));
      }

      expect(correctMs, `round 1: C never showed the server's counts (mismatch: ${mismatch1.join('; ')})`).not.toBeNull();
      expect(correctMs!, 'round 1: ms from the link coming back to the correct counts').toBeLessThanOrEqual(CATCHUP_MS);
      expect(win.longTasks, 'long tasks during the catch-up').toBe(0);
      expect(win.minFps, 'lowest 1 s rAF window during the catch-up').toBeGreaterThanOrEqual(FPS_MIN);
      expect(longControl, 'the long-task observer did not see a 120 ms control block: 0 would mean nothing').toBe(true);
      expect(controlled, 'no animation ran before the outage or on the live control: the replay count would mean nothing').toBe(true);
      expect(untouchedPlays, 'plays on messages nobody touched while C was offline').toBe(0);
      expect(maxPer, 'most plays of one message on the catch-up').toBeLessThanOrEqual(1);
      expect(afterReload.length, 'plays after a reload').toBe(0);
      expect(mismatch1, 'round 1 mismatch').toEqual([]);
      expect(lostOrDup1, 'round 1: reactions on the server minus ops sent').toBe(0);
      expect(pull503, 'round 1: log pull answers that were not 200').toBe(0);
      expect(mismatch2, 'round 2 mismatch').toEqual([]);
      expect(lostOrDup2, 'round 2: reactions on the server minus ops sent').toBe(0);
    } finally {
      wireC.close();
      wireA.close();
      wireB.close();
      await dev.close();
      await world.close?.();
    }
  });

  // The chat list for a chat that is not open: there is no reaction badge. A SIGNAL for a closed chat queues one background catch-up of
  // its log, and the list's line ("A reacted to your message", made from the stored rows) shows without opening the chat. A newer
  // message takes the line's place.
  test('C sits in another chat while A reacts on C\'s message: the list says who reacted, then the newer message replaces it', async () => {
    test.setTimeout(180_000);
    const world = (await o2oWorld())!;
    const run = runId();
    // A group needs at least two other members (the server answers 400 otherwise): B is there and stays quiet.
    const [c, a, b] = ['viewer', 'alice', 'bob'].map((role) => accountName(run, role)) as [string, string, string];
    world.addUsers([c, a, b]);
    const target = await world.group(c, [a, b], `okr-o2o-line-${run}`);
    const other = await world.group(c, [a, b], `okr-o2o-other-${run}`);
    const wireC = await O2oWire.connect(world, c, 'wire-c');
    const wireA = await O2oWire.connect(world, a, 'wire-a');
    const body = `okr o2o line ${run}`;
    const ack = await wireC.send(target.conv, body);
    expect(ack?.server_id, 'the message was not saved').toBeGreaterThan(0);
    await wireC.send(other.conv, `okr o2o elsewhere ${run}`);
    const dev = await openO2oDevice(world, c, other.rail, process.env.HEADED === '1');
    try {
      const { page } = dev;
      const name = typeof target.rail === 'string' ? new RegExp(`^${target.rail}\\b`) : target.rail;
      const row = page.getByRole('button', { name });
      const line = row.getByTestId('react-line');
      await expect(row).toContainText(body, { timeout: 30_000 });
      await wireA.react(target.conv, ack!.server_id!, 'heart');
      const reactedAt = Date.now();
      let shownMs: number | null = null;
      try {
        await expect(line).toHaveText(`${a} reacted to your message`, { timeout: CATCHUP_MS });
        shownMs = Date.now() - reactedAt;
      } catch { /* recorded below */ }
      const newer = `okr o2o newer ${run}`;
      await wireA.send(target.conv, newer);
      let replaced = false;
      try {
        await expect(row).toContainText(newer, { timeout: 15_000 });
        await expect(line).toHaveCount(0);
        replaced = true;
      } catch { /* recorded below */ }
      const mode = `${o2oClient()}, ${world.kind} stack`;
      const check = {
        row: 'o2o' as const, name: 'closed-chat-react-line', tier: 'playwright' as const,
        measured: `${mode}: A reacted on C's message while C had another chat open; the list line "${a} reacted to your message" ${shownMs === null ? `did not show within ${CATCHUP_MS} ms` : `showed after ${shownMs} ms`}; `
          + `a newer message ${replaced ? 'replaced it' : 'did NOT replace it'}`,
        threshold: `the closed chat's row names who reacted within ${CATCHUP_MS} ms, and a newer message takes its place`,
        ...(shownMs !== null && { value: shownMs }), unit: 'ms', samples: 1,
        status: shownMs !== null && replaced ? 'pass' as const : 'fail' as const,
      };
      console.log(`[okr o2o] ${check.name} ${check.status}: ${check.measured}`);
      if (LIVE) recordCheck(check);
      expect(shownMs, 'the closed chat\'s row never named who reacted').not.toBeNull();
      expect(replaced, 'a newer message did not take the reaction line\'s place').toBe(true);
    } finally {
      wireC.close();
      wireA.close();
      await dev.close();
      await world.close?.();
    }
  });
});
