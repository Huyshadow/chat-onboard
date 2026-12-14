import { expect, test, type BrowserContext, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import {
  LIVE_SKIP, WireDevice, accountName, addUsers, barItem, chipOf, createGroup, liveEnv, messageWith, nonZero, okrClient, openBar, openLiveDevice, pause, pullTruth,
  readCounts, readPlays, runId, startLiveWeb, type LiveEnv,
} from './live';
import { installPlayLog, readPlayLog } from './live-o2o';

// The power ladder (REACTION_POWER_LADDER=1), live on the desktop app: the main process's powerMonitor events reach the page and the
// page's received plays follow the level. The heat is faked by emitting powerMonitor's own events in the app's main process, so the
// real path runs from there on (power-signals.ts → power:signals → preload → page-power.ts → receive budget / renderer):
//   1. full     (nominal heat)   bob's tap on my message's pill, on screen, plays
//   2. minimal  (serious heat)   bob's tap shows its count with no play; my own tap still plays
//   3. back up  (nominal again)  one step per REACTION_POWER_UP_MS (3 s here), checked every 5 s: bob's tap plays again
// The battery alone is set to keep full (REACTION_POWER_ON_BATTERY=full), so a run on battery reads the same. macOS Low Power Mode, a
// machine short of memory (under 10 % free) and the page's CPU pressure are real readings: step 1 waits up to 60 s for full and, if it
// never comes, prints each level the page took with its signals (<html data-reaction-power>).
// Run: pnpm test:live:power  (installs the Lottie set, then drives the desktop app on the live stack)

const live = liveEnv();
const UP_MS = 3_000;
// The level checks every 5 s while it waits to climb (POWER_CHECK_MS): two steps up, with margin.
const CLIMB_MS = 2 * (UP_MS + 5_000) + 2_000;
// A received tap plays after the pill's dwell and the start stagger; with no play by then, it is not going to.
const NO_PLAY_MS = 10_000;

const emitThermal = (app: ElectronApplication, state: 'nominal' | 'fair' | 'serious' | 'critical') =>
  app.evaluate(({ powerMonitor }, s) => { powerMonitor.emit('thermal-state-change', { state: s }); }, state);

/** A received tap plays only in a focused window (usePillSeen): another app in front (the terminal running this) would hold every play
 * back. The main process brings the window to the front, as a click would. */
async function focusWindow(app: ElectronApplication, page: Page) {
  await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    electronApp.focus({ steal: true });
    BrowserWindow.getAllWindows()[0]?.focus();
  });
  await expect.poll(() => page.evaluate(() => document.hasFocus()), { timeout: 5_000, message: 'the app window did not take focus' }).toBe(true);
}

/** Every level the page takes (<html data-reaction-power>, set by main.tsx) with its signals, from the first load on. */
async function installLevelLog(context: BrowserContext) {
  await installPlayLog(context);
  await context.addInitScript(() => {
    const log: { t: number; level: string; why: string }[] = [];
    (window as unknown as { __powerLevels: typeof log }).__powerLevels = log;
    new MutationObserver(() => {
      const el = document.documentElement;
      const level = el.dataset.reactionPower;
      if (level && log.at(-1)?.level !== level) log.push({ t: Math.round(performance.now()), level, why: el.dataset.reactionPowerWhy ?? '' });
    // The document, not its <html>: the element there when this runs is not the one the page ends up with.
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-reaction-power'] });
  });
}
const levelOf = (page: Page) => page.evaluate(() => document.documentElement.dataset.reactionPower ?? 'unset');
const levelLog = (page: Page) => page.evaluate(() => (window as unknown as { __powerLevels: unknown[] }).__powerLevels);

/** Plays mounted in the pill of the message with this text: a received tap plays there, not on the page's tap host. */
const pillPlays = async (page: Page, body: string) => (await readPlayLog(page)).filter((e) => e.kind === 'pill' && e.row?.includes(body)).length;

/** Bob reacts on the message `body`; waits until the screen and the server both show `want`, and returns the pill plays that started meanwhile. */
async function bobTaps(env: LiveEnv, app: ElectronApplication, page: Page, bob: WireDevice, conv: number, id: number, body: string, emoji: string, want: Record<string, number>, settleMs: number) {
  const msg = messageWith(page, body);
  // A received play waits until its pill is half seen (the desktop window is 1100 x 720).
  await chipOf(msg).first().scrollIntoViewIfNeeded();
  await focusWindow(app, page);
  const before = await pillPlays(page, body);
  await bob.react(conv, id, emoji);
  await expect.poll(async () => nonZero((await pullTruth(env, bob.user, conv, [id])).get(id)!.counts), { timeout: 15_000 }).toEqual(want);
  await expect.poll(() => readCounts(msg), { timeout: 15_000, message: `screen count after bob's ${emoji}` }).toEqual(want);
  const end = Date.now() + settleMs;
  while (Date.now() < end && (await pillPlays(page, body)) === before) await pause(250);
  return (await pillPlays(page, body)) - before;
}

test.describe('live: the power ladder follows the machine', () => {
  test.skip(!live, LIVE_SKIP);
  test.skip(okrClient() !== 'desktop', 'desktop only: the heat comes from the main process (OKR_CLIENT=desktop)');

  test('serious heat stops received plays, nominal heat brings them back one step at a time', async () => {
    test.setTimeout(240_000);
    // Read by the app's main process when it starts (launchApp passes this process's env).
    Object.assign(process.env, {
      REACTION_POWER_LADDER: '1', REACTION_POWER_UP_MS: String(UP_MS), REACTION_POWER_ON_BATTERY: 'full',
    });
    const env = live!;
    const run = runId();
    const alice = accountName(run, 'alice');
    const bob = accountName(run, 'bob');
    const carol = accountName(run, 'carol');
    const title = `power-${run}`;
    addUsers(env, [alice, bob, carol]);
    const conv = await createGroup(env, alice, [bob, carol], title);
    const bobWire = await WireDevice.connect(env, bob, 'bob-phone');
    const web = await startLiveWeb(env, null, process.env.HEADED === '1');
    try {
      const bodies = [`power full ${run}`, `power minimal ${run}`, `power back ${run}`];
      const ids: number[] = [];
      // Alice's own messages: a received tap plays on the author's pill only (page-reacts.ts).
      const aliceWire = await WireDevice.connect(env, alice, 'alice-phone');
      for (const body of bodies) {
        const ack = await aliceWire.send(conv, body);
        expect(ack?.server_id, `${body} was not saved`).toBeGreaterThan(0);
        ids.push(ack!.server_id!);
      }
      aliceWire.close();
      // Each message gets bob's first heart before the page opens: its pill is on screen from the start, so a later tap passes the dwell.
      for (const id of ids) await bobWire.react(conv, id, 'heart');
      const d = await openLiveDevice(web, env, alice, title, installLevelLog);
      const app = web.apps[0]!;
      const [m1, m2, m3] = bodies.map((b) => messageWith(d.page, b)) as [Locator, Locator, Locator];
      for (const m of [m1, m2, m3]) await expect.poll(() => readCounts(m), { timeout: 30_000 }).toEqual({ heart: 1 });
      await pause(1_500);

      // ---- 1. full ----
      await emitThermal(app, 'nominal');
      // The page's own CPU pressure may drop the level while the app starts and signs in; it climbs back one step per UP_MS. Chrome
      // sends CPU pressure only to a focused window: without focus the level would wait on a reading that never comes.
      await focusWindow(app, d.page);
      await expect.poll(() => levelOf(d.page), { timeout: 60_000, message: 'the page never reached full' }).toBe('full')
        .catch(async (e: unknown) => { console.log(`[live power] levels: ${JSON.stringify(await levelLog(d.page))}`); throw e; });
      const startLevels = await levelLog(d.page);
      const fullPlays = await bobTaps(env, app, d.page, bobWire, conv, ids[0]!, bodies[0]!, 'wow', { heart: 1, wow: 1 }, NO_PLAY_MS);
      expect(fullPlays, 'full: bob\'s tap did not play').toBeGreaterThan(0);

      // ---- 2. minimal ----
      await emitThermal(app, 'serious');
      await expect.poll(() => levelOf(d.page), { timeout: 2_000, message: 'serious heat did not drop the page to minimal' }).toBe('minimal');
      const minimalPlays = await bobTaps(env, app, d.page, bobWire, conv, ids[1]!, bodies[1]!, 'haha', { heart: 1, haha: 1 }, NO_PLAY_MS);
      expect(minimalPlays, 'minimal: bob\'s tap played').toBe(0);
      // My own tap still plays at minimal (its small cap is 8, not 0).
      const mineBefore = await readPlays(d.page);
      // The bar can still be opening (not stable) or redraw under the click (detached): open and click again until the click lands.
      await expect(async () => {
        await openBar(d.page, m2);
        await barItem(m2, 'Heart').click({ timeout: 2_000 });
      }).toPass({ timeout: 15_000 });
      await d.page.keyboard.press('Escape');
      await expect.poll(async () => (await readPlays(d.page)).tap - mineBefore.tap, { timeout: 5_000, message: 'minimal: my own tap did not play' }).toBeGreaterThan(0);
      await expect.poll(() => readCounts(m2), { timeout: 15_000 }).toEqual({ haha: 1, heart: 2 });

      // ---- 3. back up ----
      await emitThermal(app, 'nominal');
      await expect.poll(() => levelOf(d.page), { timeout: CLIMB_MS, message: 'no step up to reduced' }).toBe('reduced');
      await expect.poll(() => levelOf(d.page), { timeout: CLIMB_MS, message: 'no step up to full' }).toBe('full');
      const backPlays = await bobTaps(env, app, d.page, bobWire, conv, ids[2]!, bodies[2]!, 'sad', { heart: 1, sad: 1 }, NO_PLAY_MS);
      expect(backPlays, `back up: bob's tap did not play ${CLIMB_MS} ms after the heat went nominal`).toBeGreaterThan(0);

      console.log(`[live power] plays: full ${fullPlays}, minimal ${minimalPlays}, back ${backPlays}`);
      console.log(`[live power] levels before step 1: ${JSON.stringify(startLevels)}`);
      console.log(`[live power] levels: ${JSON.stringify(await levelLog(d.page))}`);
      expect(d.errors.filter((e) => /power|uncaught/i.test(e)), 'page errors').toEqual([]);
    } finally {
      bobWire.close();
      await web.close();
      for (const key of ['REACTION_POWER_LADDER', 'REACTION_POWER_UP_MS', 'REACTION_POWER_ON_BATTERY']) delete process.env[key];
    }
  });
});
