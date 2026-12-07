import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  LIVE_SKIP, WireDevice, accountName, addUsers, barItem, chipOf, createGroup, liveEnv, messageWith, nonZero, openBar, openLiveDevice, pause,
  pullTruth, readCounts, runId, startLiveWeb, type LiveEnv,
} from './live';

// The sender's own clears, live: the device that clears gets no SIGNAL for it (the server signals the other devices), so its own pull
// after the ACK is what brings the clear rows into its store. Three cases on the real stack:
//   1. clear of one emoji (the reactions dialog), 2. clear of everything ("Remove my reactions"),
//   3. a clear of everything that removed nothing: one log row with no react (key "", amount 0). Desktop refused that row before
//      #274 and the chat's cursor stuck, so a later react by someone else never showed. Here bob reacts after it and must show.
// After each clear the screen must equal the server and still equal it 8 s later (past the old 5 s ACK hold), with no "sending".
// Run: pnpm test:live:clear  (installs the Lottie set with `pnpm assets:lottie`, then drives the desktop app on the live stack;
// for the web client: bash scripts/test-live.sh ui tests/e2e/reaction/live-clear.spec.ts)

const live = liveEnv();
const HOLD_MS = 8_000;

const truthOf = async (env: LiveEnv, user: string, conv: number, msg: number) => (await pullTruth(env, user, conv, [msg])).get(msg)!;

/** Polls until the server's log, folded as `user`, has `want` on the message. */
async function serverHas(env: LiveEnv, user: string, conv: number, msg: number, want: Record<string, number>) {
  await expect.poll(async () => nonZero((await truthOf(env, user, conv, msg)).counts), { timeout: 15_000 }).toEqual(want);
}

const chipLabel = async (msg: Locator) => ((await chipOf(msg).count()) === 0 ? '' : ((await chipOf(msg).getAttribute('aria-label')) ?? ''));

/** The screen shows `want` and nothing is "sending", now and still after HOLD_MS. */
async function screenSettles(msg: Locator, want: Record<string, number>, what: string) {
  await expect.poll(() => readCounts(msg), { timeout: 15_000, message: `${what}: screen` }).toEqual(want);
  await expect.poll(() => chipLabel(msg), { timeout: 15_000, message: `${what}: still sending` }).not.toMatch(/, sending$/);
  await pause(HOLD_MS);
  expect(await readCounts(msg), `${what}: screen ${HOLD_MS} ms later`).toEqual(want);
  expect(await chipLabel(msg), `${what}: sending ${HOLD_MS} ms later`).not.toMatch(/, sending$/);
}

/** Clears one of my reacts from the reactions dialog (the chip opens it), then closes the dialog. */
async function clearFromDialog(page: Page, msg: Locator, label: string) {
  // A hover bar (opened by the pointer resting on a bubble) can sit over the chip: move away and close it first.
  await page.mouse.move(0, 0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu', { name: 'Pick a reaction' })).toHaveCount(0);
  await chipOf(msg).click({ timeout: 5_000 });
  const dialog = page.getByRole('dialog', { name: 'Reactions' });
  await dialog.getByRole('button', { name: `Remove my ${label}` }).click({ timeout: 5_000 });
  if (await dialog.isVisible()) await dialog.getByRole('button', { name: 'Close' }).click({ timeout: 5_000 });
  await expect(dialog).toBeHidden();
}

async function tap(page: Page, msg: Locator, label: string) {
  await openBar(page, msg);
  await barItem(msg, label).click({ timeout: 4_000 });
  await page.keyboard.press('Escape');
}

test.describe('live: the sender clears its reactions', () => {
  test.skip(!live, LIVE_SKIP);

  test('clear one, clear all, and a clear that removed nothing: the screen of the sender follows the server', async () => {
    test.setTimeout(300_000);
    const env = live!;
    const run = runId();
    const alice = accountName(run, 'alice');
    const bob = accountName(run, 'bob');
    const title = `clear-${run}`;
    // A group needs two members besides its creator: carol only makes the count.
    const carol = accountName(run, 'carol');
    addUsers(env, [alice, bob, carol]);
    const conv = await createGroup(env, alice, [bob, carol], title);
    const bobWire = await WireDevice.connect(env, bob, 'bob-phone');
    // My other device connects only for its clear (step 3): a wire device sends no heartbeat and the CS closes it after 30 s idle.
    let alicePhone: WireDevice | null = null;
    const web = await startLiveWeb(env, null, process.env.HEADED === '1');
    const mainLog: string[] = [];
    try {
      const bodies = [`clear one ${run}`, `clear noop ${run}`];
      const ids: number[] = [];
      for (const body of bodies) {
        const ack = await bobWire.send(conv, body);
        expect(ack?.server_id, `${body} was not saved`).toBeGreaterThan(0);
        ids.push(ack!.server_id!);
      }
      const [m1, m2] = ids as [number, number];
      const d = await openLiveDevice(web, env, alice, title);
      // The desktop's main process does the log pull: its DAL errors land on its stdout/stderr, not in the page.
      for (const app of web.apps) {
        app.process().stdout?.on('data', (b: Buffer) => mainLog.push(b.toString()));
        app.process().stderr?.on('data', (b: Buffer) => mainLog.push(b.toString()));
      }
      const msg1 = messageWith(d.page, bodies[0]!);
      const msg2 = messageWith(d.page, bodies[1]!);
      await expect(msg1).toBeVisible({ timeout: 30_000 });
      await expect(msg2).toBeVisible({ timeout: 30_000 });

      // ---- 1. clear one emoji ----
      await tap(d.page, msg1, 'Heart');
      await tap(d.page, msg1, 'Heart');
      await tap(d.page, msg1, 'Like');
      await serverHas(env, alice, conv, m1, { heart: 2, like: 1 });
      await screenSettles(msg1, { heart: 2, like: 1 }, 'after the taps');
      await clearFromDialog(d.page, msg1, 'Heart');
      await serverHas(env, alice, conv, m1, { like: 1 });
      await screenSettles(msg1, { like: 1 }, 'clear one');
      // Someone else reacts after my clear: the cursor moved past my clear rows.
      await bobWire.react(conv, m1, 'wow');
      await screenSettles(msg1, { like: 1, wow: 1 }, 'bob after clear one');

      // ---- 2. clear everything ----
      await openBar(d.page, msg1);
      await msg1.getByRole('menuitem', { name: 'Remove my reactions' }).click({ timeout: 4_000 });
      await d.page.keyboard.press('Escape');
      await serverHas(env, alice, conv, m1, { wow: 1 });
      expect((await truthOf(env, alice, conv, m1)).mine, 'mine on the server after clear all').toEqual([]);
      await screenSettles(msg1, { wow: 1 }, 'clear all');

      // ---- 3. a clear that removed nothing (key "", amount 0), from my other device ----
      const before = (await truthOf(env, alice, conv, m2)).rev;
      alicePhone = await WireDevice.connect(env, alice, 'alice-phone');
      await alicePhone.clear(conv, m2);
      const noop = await truthOf(env, alice, conv, m2);
      expect(noop.rev, 'the no-op clear wrote a log row').toBeGreaterThan(before);
      expect(nonZero(noop.counts)).toEqual({});
      // bob's react comes after the empty-key row: the desktop pull must get past it to draw this.
      await bobWire.react(conv, m2, 'haha');
      await screenSettles(msg2, { haha: 1 }, 'bob after the no-op clear');
      // And my own tap after it: ACK, pull to its seq, stays drawn.
      await tap(d.page, msg2, 'Sad');
      await serverHas(env, alice, conv, m2, { haha: 1, sad: 1 });
      await screenSettles(msg2, { haha: 1, sad: 1 }, 'my tap after the no-op clear');
      // And the sender clears that tap: the clear is the newest row of the message.
      await clearFromDialog(d.page, msg2, 'Sad');
      await serverHas(env, alice, conv, m2, { haha: 1 });
      await screenSettles(msg2, { haha: 1 }, 'clear my tap after the no-op clear');

      const refused = mainLog.join('').split('\n').filter((l) => /DalError|Invalid request|pull_failed/.test(l));
      console.log(`[live clear] ${web.apps.length} desktop app(s); main-process lines ${mainLog.join('').split('\n').length}; refused/failed pulls ${refused.length}`);
      expect(refused, 'the desktop refused or failed a log pull').toEqual([]);
      expect(d.errors.filter((e) => /DalError|Invalid request|pull_failed/.test(e)), 'page errors about the pull').toEqual([]);
    } finally {
      bobWire.close();
      alicePhone?.close();
      await web.close();
    }
  });
});
