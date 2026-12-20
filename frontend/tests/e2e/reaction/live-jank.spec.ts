import { expect, test, type BrowserContext, type CDPSession, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { LIVE_SKIP, WireDevice, accountName, addUsers, barItem, createGroup, liveEnv, messageWith, okrClient, openBar, openLiveDevice, pause, readCounts, runId, startLiveWeb } from './live';
import { installPlayLog, readPlayLog } from './live-o2o';

// The power ladder's page jank (REACTION_POWER_LADDER=1), live on the desktop app: DevTools CPU throttling (CDP
// Emulation.setCPUThrottlingRate, what the DevTools Performance panel sets) shows in no CPU pressure reading, only in the page's long
// animation frames. The page's CPU pressure is left out (the machine's real load would move the level). The page runs the same small timer work all along (10 ms every 100 ms), so only the throttle changes:
//   1. rate 1    the page stays full; hovering a bar react plays its hover clip
//   2. rate 20   the same work now fills the main thread: minimal, and the why names jank critical
//   3. minimal   hovering plays nothing; my tap still plays; two taps on two reacts never draw at once (solo)
//   4. rate 1    back to full one step per REACTION_POWER_UP_MS; hover plays again
// Run: pnpm test:live:jank  (installs the Lottie set, then drives the desktop app on the live stack)

const live = liveEnv();
const UP_MS = 3_000;
const HOLD_MS = 2_000;
// The level checks every 5 s while it waits to climb (POWER_CHECK_MS): two steps up, with margin.
const CLIMB_MS = 2 * (UP_MS + 5_000) + 5_000;
// Jank is read per 5 s window and counts after the hold: two windows plus the hold, with margin (the throttled page is slow).
const DROP_MS = 2 * 5_000 + HOLD_MS + 10_000;

async function focusWindow(app: ElectronApplication, page: Page) {
  await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    electronApp.focus({ steal: true });
    BrowserWindow.getAllWindows()[0]?.focus();
  });
  await expect.poll(() => page.evaluate(() => document.hasFocus()), { timeout: 5_000, message: 'the app window did not take focus' }).toBe(true);
}

/** The play log, plus the most play surfaces holding a canvas at once (sampled every frame), which solo keeps at 1. */
async function installLogs(context: BrowserContext) {
  await installPlayLog(context);
  await context.addInitScript(() => {
    // The machine's real CPU pressure (live-power.spec.ts covers it) reads critical while the machine is busy (a build, the stack):
    // without it only the page's jank moves the level here.
    delete (window as unknown as { PressureObserver?: unknown }).PressureObserver;
    const w = window as unknown as { __maxDrawing: number };
    w.__maxDrawing = 0;
    const sample = () => {
      const drawing = Array.from(document.querySelectorAll('[data-testid=reaction-lottie-host]')).filter((h) => h.querySelector('canvas')).length;
      if (drawing > w.__maxDrawing) w.__maxDrawing = drawing;
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    // Every level the page takes, with its signals then.
    const levels: { t: number; level: string; why: string }[] = [];
    (window as unknown as { __powerLevels: typeof levels }).__powerLevels = levels;
    new MutationObserver(() => {
      const el = document.documentElement;
      const level = el.dataset.reactionPower;
      if (level && levels.at(-1)?.level !== level) levels.push({ t: Math.round(performance.now()), level, why: el.dataset.reactionPowerWhy ?? '' });
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-reaction-power'] });
  });
}
/** Full and still full `ms` later, with no other level between: the app's start reads a real CPU pressure spike (minimal for a few
 * seconds, then the climb), so a first full can come before it. */
async function steadyFull(page: Page, ms: number, timeoutMs: number) {
  const end = Date.now() + timeoutMs;
  let since: number | null = null;
  while (Date.now() < end) {
    if ((await levelOf(page)) !== 'full') since = null;
    else if ((since ??= Date.now()) <= Date.now() - ms) return;
    await pause(250);
  }
  throw new Error(`the page did not stay at full for ${ms} ms: ${await levelLog(page)}`);
}
/** What the page itself sees for 5 s: whether it has long animation frames at all, and their summed duration. */
const frameProbe = (page: Page) => page.evaluate(() => new Promise<string>((resolve) => {
  let sink = 0;
  const t1 = performance.now();
  for (let i = 0; i < 400_000; i++) sink += Math.sqrt(i);
  const spinMs = Math.round(performance.now() - t1);
  const where = `spin ${spinMs} ms (${sink > 0 ? 'ran' : ''}), ${document.visibilityState}, focus ${document.hasFocus()}`;
  const types = PerformanceObserver.supportedEntryTypes;
  if (!types.includes('long-animation-frame')) { resolve(`no long-animation-frame (${types.join(',')})`); return; }
  let n = 0;
  let ms = 0;
  const o = new PerformanceObserver((list) => { for (const e of list.getEntries()) { n++; ms += e.duration; } });
  o.observe({ type: 'long-animation-frame', buffered: false });
  const t0 = performance.now();
  setTimeout(() => { o.disconnect(); resolve(`${where}; ${n} long frames, ${Math.round(ms)} ms in ${Math.round(performance.now() - t0)} ms`); }, 5_000);
}));
const levelLog = (page: Page) => page.evaluate(() => JSON.stringify((window as unknown as { __powerLevels: unknown[] }).__powerLevels));
const levelOf = (page: Page) => page.evaluate(() => document.documentElement.dataset.reactionPower ?? 'unset');
const whyOf = (page: Page) => page.evaluate(() => document.documentElement.dataset.reactionPowerWhy ?? '');
const resetMaxDrawing = (page: Page) => page.evaluate(() => { (window as unknown as { __maxDrawing: number }).__maxDrawing = 0; });
const maxDrawing = (page: Page) => page.evaluate(() => (window as unknown as { __maxDrawing: number }).__maxDrawing);
/** Plays whose surface was shown (the renderer started) for this clip since the log had `from` entries. */
const shown = async (page: Page, clip: string, from = 0) => (await readPlayLog(page)).slice(from).filter((e) => e.kind === 'shown' && e.clip === clip).length;
const logLength = async (page: Page) => (await readPlayLog(page)).length;

/** The page's own timer work, the same at every throttle rate: a fixed loop count that takes ~10 ms at rate 1 (measured after a
 * warm-up, so the JIT has compiled it), every 100 ms: no long frame at rate 1. (A loop that runs until a time passes would take its
 * time at any rate: the throttle slows work, not the clock. CDP throttling also slows in bursts, about 7-15x measured for 20x, so
 * the work is sized for the low end.) */
const startWork = (page: Page) => page.evaluate(() => {
  let sink = 0;
  const spin = (n: number) => { for (let i = 0; i < n; i++) sink += Math.sqrt(i); return sink; };
  for (let k = 0; k < 20; k++) spin(100_000);
  const t0 = performance.now();
  spin(1_000_000);
  const n = Math.max(1, Math.round((1_000_000 * 10) / Math.max(0.1, performance.now() - t0)));
  (window as unknown as { __work: number }).__work = window.setInterval(() => spin(n), 100);
  return n;
});

/** A fixed loop's time on the page now, ms (the median of 5). */
const spinMs = (page: Page) => page.evaluate(() => {
  const times: number[] = [];
  let sink = 0;
  for (let k = 0; k < 5; k++) {
    const t = performance.now();
    for (let i = 0; i < 200_000; i++) sink += Math.sqrt(i);
    times.push(performance.now() - t + (sink < 0 ? 1 : 0));
  }
  return times.sort((a, b) => a - b)[2]!;
});

/** Sets the CPU throttle and checks it took: a run on the live stack once saw no slowdown after the first send. */
async function throttle(cdp: CDPSession, page: Page, rate: number, baseMs: number) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate });
    const ms = await spinMs(page);
    if (rate === 1 || ms >= baseMs * 5) return ms;
    console.log(`[live jank] throttle ${rate}x not in effect (spin ${ms.toFixed(1)} ms, base ${baseMs.toFixed(1)} ms), attempt ${attempt}`);
    await pause(500);
  }
  throw new Error(`Emulation.setCPUThrottlingRate ${rate} never slowed the page`);
}
const stopWork = (page: Page) => page.evaluate(() => window.clearInterval((window as unknown as { __work: number }).__work));

/** Opens the bar and hovers each react in turn for `ms`; returns the hover plays shown meanwhile. Counted from before the bar opens:
 * opening plays every react's hover clip once (the intro), and a hover over a react still in its intro starts no new play. */
async function hoverBar(page: Page, msg: Locator, ms: number): Promise<number> {
  await page.keyboard.press('Escape');
  const from = await logLength(page);
  await expect(async () => openBar(page, msg)).toPass({ timeout: 30_000 });
  const end = Date.now() + ms;
  for (const label of ['Like', 'Heart', 'Haha', 'Wow']) {
    if (Date.now() > end) break;
    await barItem(msg, label).hover({ timeout: 10_000 });
    await pause(500);
  }
  return shown(page, 'hover', from);
}

test.describe('live: DevTools CPU throttling drops the power ladder', () => {
  test.skip(!live, LIVE_SKIP);
  test.skip(okrClient() !== 'desktop', 'desktop only (OKR_CLIENT=desktop)');

  test('jank at 20x throttle: minimal, hover still, one tap at a time; rate 1 climbs back', async () => {
    test.setTimeout(300_000);
    Object.assign(process.env, {
      REACTION_POWER_LADDER: '1', REACTION_POWER_UP_MS: String(UP_MS), REACTION_POWER_CPU_HOLD_MS: String(HOLD_MS), REACTION_POWER_ON_BATTERY: 'full',
    });
    const env = live!;
    const run = runId();
    const alice = accountName(run, 'alice');
    const bob = accountName(run, 'bob');
    const carol = accountName(run, 'carol');
    const title = `jank-${run}`;
    addUsers(env, [alice, bob, carol]);
    // A group takes at least two other members.
    const conv = await createGroup(env, alice, [bob, carol], title);
    const web = await startLiveWeb(env, null, process.env.HEADED === '1');
    try {
      const bodies = [`jank full ${run}`, `jank minimal ${run}`, `jank back ${run}`];
      const aliceWire = await WireDevice.connect(env, alice, 'alice-phone');
      for (const body of bodies) expect((await aliceWire.send(conv, body))?.server_id, `${body} was not saved`).toBeGreaterThan(0);
      aliceWire.close();
      const d = await openLiveDevice(web, env, alice, title, installLogs);
      const app = web.apps[0]!;
      const [m1, m2, m3] = bodies.map((b) => messageWith(d.page, b)) as [Locator, Locator, Locator];
      await expect(m3).toBeVisible({ timeout: 30_000 });
      const cdp = await d.page.context().newCDPSession(d.page);
      await focusWindow(app, d.page);
      console.log(`[live jank] work loop: ${await startWork(d.page)} steps per 100 ms`);

      // ---- 1. rate 1: full ----
      await steadyFull(d.page, 8_000, 90_000);
      const fullHover = await hoverBar(d.page, m1, 3_000);
      expect(fullHover, 'full: hovering the bar played no hover clip').toBeGreaterThan(0);
      await d.page.keyboard.press('Escape');
      await pause(5_000);
      expect(await levelOf(d.page), `rate 1: the page's own work alone dropped the level: ${await levelLog(d.page)}`).toBe('full');

      // ---- 2. rate 20: minimal from jank ----
      const baseMs = await spinMs(d.page);
      const slowMs = await throttle(cdp, d.page, 20, baseMs);
      console.log(`[live jank] fixed loop: ${baseMs.toFixed(1)} ms at rate 1, ${slowMs.toFixed(1)} ms at 20x`);
      await expect.poll(() => levelOf(d.page), { timeout: DROP_MS, message: '20x throttle did not drop the page to minimal' }).toBe('minimal')
        .catch(async (e: unknown) => { console.log(`[live jank] why: ${await whyOf(d.page)}; levels ${await levelLog(d.page)}; frames ${await frameProbe(d.page)}`); throw e; });
      const why = await whyOf(d.page);
      expect(why, 'minimal for another reason than jank').toContain('"jank":"critical"');

      // ---- 3. minimal: hover still, my tap plays, one at a time ----
      const minimalHover = await hoverBar(d.page, m2, 4_000);
      expect(minimalHover, 'minimal: a hover clip played').toBe(0);
      await resetMaxDrawing(d.page);
      const from = await logLength(d.page);
      // Two reacts tapped back to back: their taps would overlap at full; solo stops the first when the second starts.
      await barItem(m2, 'Heart').click({ timeout: 15_000 });
      await expect(async () => {
        await openBar(d.page, m2);
        await barItem(m2, 'Wow').click({ timeout: 5_000 });
      }).toPass({ timeout: 30_000 });
      await expect.poll(() => shown(d.page, 'tap', from), { timeout: 15_000, message: 'minimal: my own tap did not play' }).toBeGreaterThan(0);
      await expect.poll(() => readCounts(m2), { timeout: 20_000 }).toEqual({ heart: 1, wow: 1 });
      await pause(2_000);
      const most = await maxDrawing(d.page);
      expect(most, 'minimal (jank): more than one animation drew at once').toBeLessThanOrEqual(1);
      await d.page.keyboard.press('Escape');

      // ---- 4. rate 1: back to full, hover plays again ----
      await throttle(cdp, d.page, 1, baseMs);
      await expect.poll(() => levelOf(d.page), { timeout: CLIMB_MS, message: 'no step up to reduced' }).toBe('reduced');
      await expect.poll(() => levelOf(d.page), { timeout: CLIMB_MS, message: 'no step up to full' }).toBe('full');
      const backHover = await hoverBar(d.page, m3, 3_000);
      expect(backHover, 'back at full: hovering played no hover clip').toBeGreaterThan(0);

      console.log(`[live jank] hover plays: full ${fullHover}, minimal ${minimalHover}, back ${backHover}; most drawing at once in minimal: ${most}`);
      console.log(`[live jank] minimal why: ${why}`);
      console.log(`[live jank] levels: ${await levelLog(d.page)}`);
      await stopWork(d.page);
      expect(d.errors.filter((e) => /power|uncaught/i.test(e)), 'page errors').toEqual([]);
    } finally {
      await web.close();
      for (const key of ['REACTION_POWER_LADDER', 'REACTION_POWER_UP_MS', 'REACTION_POWER_CPU_HOLD_MS', 'REACTION_POWER_ON_BATTERY']) delete process.env[key];
    }
  });
});
