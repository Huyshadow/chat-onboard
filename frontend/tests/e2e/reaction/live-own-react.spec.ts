import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import {
  LIVE_SKIP, WireDevice, accountName, addUsers, chipOf, createGroup, liveEnv, messageWith, nonZero, okrClient, openLiveDevice, pause,
  pullTruth, readCounts, runId, startLiveWeb, type LiveEnv,
} from './live';
import { installPlayLog, readPlayLog } from './live-o2o';

// Which received taps animate, live on the desktop app (foldLogRows): alice watches bob's message in their group.
//   1. bob reacts on his own message           → alice's pill plays it (the author's own tap plays for everyone)
//   2. alice reacts from her phone on it        → alice's desktop plays it (my own tap from my other device)
//   3. carol reacts on bob's message            → no play on alice's desktop (another member's tap on someone else's message)
// Run: OKR_CLIENT=desktop bash scripts/test-live.sh ui tests/e2e/reaction/live-own-react.spec.ts

const live = liveEnv();
// A received tap plays after the pill's dwell and the start stagger; with no play by then, it is not going to.
const PLAY_WAIT_MS = 10_000;

/** A received tap plays only in a focused window (usePillSeen); the main process brings it to the front, as a click would. */
async function focusWindow(app: ElectronApplication, page: Page) {
  await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    electronApp.focus({ steal: true });
    BrowserWindow.getAllWindows()[0]?.focus();
  });
  await expect.poll(() => page.evaluate(() => document.hasFocus()), { timeout: 5_000, message: 'the app window did not take focus' }).toBe(true);
}

const pillPlays = async (page: Page, body: string) => (await readPlayLog(page)).filter((e) => e.kind === 'pill' && e.row?.includes(body)).length;

/** `who` reacts on the message `body`; waits until the server and the screen show `want`, and returns the pill plays meanwhile. */
async function tapAndCount(env: LiveEnv, app: ElectronApplication, page: Page, who: WireDevice, conv: number, id: number, body: string, emoji: string, want: Record<string, number>) {
  const msg = messageWith(page, body);
  await chipOf(msg).first().scrollIntoViewIfNeeded();
  await focusWindow(app, page);
  const before = await pillPlays(page, body);
  await who.react(conv, id, emoji);
  await expect.poll(async () => nonZero((await pullTruth(env, who.user, conv, [id])).get(id)!.counts), { timeout: 15_000 }).toEqual(want);
  await expect.poll(() => readCounts(msg), { timeout: 15_000, message: `screen count after ${who.user}'s ${emoji}` }).toEqual(want);
  const end = Date.now() + PLAY_WAIT_MS;
  while (Date.now() < end && (await pillPlays(page, body)) === before) await pause(250);
  return (await pillPlays(page, body)) - before;
}

test.describe('live: whose taps animate on someone else\'s message', () => {
  test.skip(!live, LIVE_SKIP);
  test.skip(okrClient() !== 'desktop', 'desktop only (OKR_CLIENT=desktop)');

  test('the author\'s own tap and my tap from my phone play; another member\'s tap does not', async () => {
    test.setTimeout(180_000);
    const env = live!;
    const run = runId();
    const [alice, bob, carol] = ['alice', 'bob', 'carol'].map((role) => accountName(run, role)) as [string, string, string];
    const title = `own-react-${run}`;
    addUsers(env, [alice, bob, carol]);
    const conv = await createGroup(env, alice, [bob, carol], title);
    const bobWire = await WireDevice.connect(env, bob, 'bob-phone');
    const web = await startLiveWeb(env, null, process.env.HEADED === '1');
    // A wire device sends no heartbeat and the CS closes it after 30 s idle: each connects just before its tap.
    let other: WireDevice | null = null;
    try {
      const bodies = [`own author ${run}`, `own phone ${run}`, `own carol ${run}`];
      const ids: number[] = [];
      for (const body of bodies) {
        const ack = await bobWire.send(conv, body);
        expect(ack?.server_id, `${body} was not saved`).toBeGreaterThan(0);
        ids.push(ack!.server_id!);
      }
      // A first tap before alice opens the chat: each pill is on screen from the start, so a later tap passes the dwell.
      for (const id of ids) await bobWire.react(conv, id, 'heart');
      const d = await openLiveDevice(web, env, alice, title, installPlayLog);
      const app = web.apps[0]!;
      for (const body of bodies) await expect.poll(() => readCounts(messageWith(d.page, body)), { timeout: 30_000 }).toEqual({ heart: 1 });
      await pause(1_500);

      const author = await tapAndCount(env, app, d.page, bobWire, conv, ids[0]!, bodies[0]!, 'wow', { heart: 1, wow: 1 });
      expect(author, 'bob\'s tap on his own message did not play on alice\'s desktop').toBeGreaterThan(0);

      other = await WireDevice.connect(env, alice, 'alice-phone');
      const phone = await tapAndCount(env, app, d.page, other, conv, ids[1]!, bodies[1]!, 'haha', { haha: 1, heart: 1 });
      expect(phone, 'alice\'s tap from her phone did not play on her desktop').toBeGreaterThan(0);
      other.close();

      other = await WireDevice.connect(env, carol, 'carol-phone');
      const member = await tapAndCount(env, app, d.page, other, conv, ids[2]!, bodies[2]!, 'sad', { heart: 1, sad: 1 });
      expect(member, 'carol\'s tap on bob\'s message played on alice\'s desktop').toBe(0);

      console.log(`[live own-react] plays: author ${author}, my phone ${phone}, other member ${member}`);
      expect(d.errors.filter((e) => /uncaught/i.test(e)), 'page errors').toEqual([]);
    } finally {
      bobWire.close();
      other?.close();
      await web.close();
    }
  });
});
