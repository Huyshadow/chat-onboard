import path from 'node:path';
import { chromium, expect, test, type Browser, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import { FrameType } from '../../src/chat/adapters/server/frame';
import { fakeServer } from '../helpers/fake-cs';
import { signInWeb, webOptions } from '../helpers/web-accounts';
import { launchApp, signInDesktop } from './helpers';

// Reactions under protocol v11, the react log (spec §6.5, F7, D1): a tap shows at once, is kept in the Page's pending_reacts, and goes out in a
// REACT batch every 300 ms (no cap, 1 batch in flight per chat) with a client_react_id that every resend reuses.
// The ACK carries the log seq of each op and no counts; the others get a REACT_SIGNAL and pull the chat's log (and so does the sender,
// for its own rows). The +1 overlay goes once the page has read the message at that seq. Every flow runs on the desktop (Electron chat process + SQLite,
// the Page's localStorage) and on the web (the page's Worker + IndexedDB, the page's localStorage).
//
// The chat server is the in-repo fake CS at protocol v11 with its HTTP API on. Its test-only hooks stand in for the network:
// `offline`/`online`, `swallowAcks` (the ack of a batch is lost after the batch is applied), `dropNextBatch` (a push is
// lost, so only getDifference can bring it) and `recall` (the message is gone: every tap on it is rejected).

type Platform = 'desktop' | 'web';

const assetsDir = path.resolve('.run/web-chat/client');
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const TARGET = 'chào bob';

interface Client {
  /** The window (or tab) showing the app; replaced by `restart` on the desktop. */
  readonly page: Page;
  /** The app is closed and started again on the same profile (desktop), or the tab reloaded (web). */
  restart(): Promise<void>;
  close(): Promise<void>;
}

async function stack() {
  const fake = fakeServer('cs-v1-reactions', new Map([[1, [{ seq: 1, body: TARGET }]]]), { http: true, fanout: true, tooFar: true });
  const port = await fake.listen();
  let bridge: Awaited<ReturnType<typeof startWebServer>> | null = null;
  let browser: Browser | null = null;
  const apps: ElectronApplication[] = [];
  return {
    fake,
    /** Signs `login` in on a new device (a fresh profile) with the conversation 1 open. */
    async open(platform: Platform, login: string): Promise<Client> {
      let client: Client;
      if (platform === 'desktop') {
        const first = await launchApp({ chatPort: port });
        apps.push(first.app);
        await signInDesktop(first.page, login);
        let current = first;
        client = {
          get page() { return current.page; },
          async restart() {
            await current.app.close();
            current = await launchApp({ userDataDir: first.userDataDir, chatPort: port });
            apps.push(current.app);
          },
          close: () => current.app.close(),
        };
      } else {
        bridge ??= await startWebServer(webOptions(`127.0.0.1:${port}`, assetsDir, fake.httpUrl));
        browser ??= await chromium.launch({ headless: true });
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        const page = await context.newPage();
        await page.goto(bridge.url);
        await signInWeb(page, login);
        client = { page, restart: () => page.reload().then(() => undefined), close: () => context.close() };
      }
      await expect(statusOf(platform, client.page)).toHaveAttribute('data-state', 'online', { timeout: 20_000 });
      await conversation(client.page).click();
      return client;
    },
    async dispose() {
      for (const app of apps) await app.close().catch(() => undefined);
      await browser?.close();
      await bridge?.close();
      await fake.close();
    },
  };
}

type Stack = Awaited<ReturnType<typeof stack>>;

const statusOf = (platform: Platform, page: Page) => page.getByTestId(platform === 'desktop' ? 'chat-status' : 'web-status');
const conversation = (page: Page) => page.getByRole('button', { name: /^Conversation 1\b/ });
const composer = (page: Page) => page.getByLabel('Message', { exact: true });
const messages = (page: Page) => page.getByTestId('chat-message');
const message = (page: Page, body: string) => messages(page).filter({ has: page.getByText(body, { exact: true }) });
const total = (msg: Locator) => msg.getByTestId('react-total');
/** The frame of a message whose kept tap is being resent (A8): no visible label, only data-status. */
const sending = (msg: Locator) => msg.locator('[data-testid=message-reacts][data-status=sending]');

async function send(page: Page, body: string) {
  await composer(page).fill(body);
  await composer(page).press('Enter');
  await expect(composer(page)).toHaveValue('');
}

/** Opens the picker on a message (when it is not open) and taps the heart `times` times, as fast as the page takes clicks. */
async function tapHeart(page: Page, msg: Locator, times = 1) {
  const heart = page.getByRole('menuitem', { name: 'Heart' });
  for (let i = 0; i < times; i++) {
    if (!(await heart.isVisible())) {
      // Zalo PC: hovering the bubble opens the bar; a page that did not open it on hover opens it on the button.
      await msg.locator('.chat-bubble').hover();
      if (!(await heart.isVisible())) await msg.getByRole('button', { name: 'React to message' }).click();
      await expect(heart).toBeVisible();
    }
    await heart.click();
  }
}

/** Opens the picker and taps the heart `times` times in one task, faster than the 500 ms step that flushes a chat's taps. */
async function tapHeartFast(page: Page, msg: Locator, times: number) {
  const heart = page.getByRole('menuitem', { name: 'Heart' });
  await msg.locator('.chat-bubble').hover();
  if (!(await heart.isVisible())) await msg.getByRole('button', { name: 'React to message' }).click();
  await expect(heart).toBeVisible();
  await heart.evaluate((el, n) => { for (let i = 0; i < n; i++) (el as HTMLElement).click(); }, times);
}

async function goOffline(s: Stack, platform: Platform, page: Page) {
  s.fake.offline('bob');
  await expect(statusOf(platform, page)).not.toHaveAttribute('data-state', 'online', { timeout: 15_000 });
}

/** Records every value the first message with this text shows as its reaction total (a DOM observer, so nothing between two
 * renders is missed), for the specs that say what the screen must never show. */
async function watchTotals(page: Page, body: string) {
  await page.evaluate((text) => {
    const w = window as unknown as { __totals: string[] };
    w.__totals = [];
    const read = () => {
      const row = Array.from(document.querySelectorAll('[data-testid=chat-message]')).find((m) => m.textContent?.includes(text));
      const value = row?.querySelector('[data-testid=react-total]')?.textContent ?? '';
      if (w.__totals.at(-1) !== value) w.__totals.push(value);
    };
    new MutationObserver(read).observe(document.body, { subtree: true, childList: true, characterData: true });
    read();
  }, body);
}
const seenTotals = (page: Page) => page.evaluate(() => (window as unknown as { __totals: string[] }).__totals.filter((v) => v !== ''));

const ids = (batches: string[][]) => batches.flat();

for (const platform of ['desktop', 'web'] as const) {
  test.describe(`v1 reactions on the ${platform}`, () => {
    test('tap ❤️ 3× fast → one batch, B sees 3, A never sees 4 or 2', async () => {
      test.setTimeout(120_000);
      const s = await stack();
      try {
        const bob = await s.open(platform, 'bob');
        const alice = await s.open(platform, 'alice');
        await watchTotals(bob.page, TARGET);
        await tapHeartFast(bob.page, message(bob.page, TARGET), 3);
        await expect(total(message(bob.page, TARGET))).toHaveText('3');
        await expect(total(message(alice.page, TARGET))).toHaveText('3', { timeout: 15_000 });
        await expect(message(bob.page, TARGET).getByTestId('message-reacts')).toHaveAttribute('data-status', 'confirmed', { timeout: 15_000 });
        await wait(1_000);
        // One batch of the three taps (each with its own id), counted once each.
        expect(s.fake.reactBatches.map((b) => b.length)).toEqual([3]);
        expect(new Set(ids(s.fake.reactBatches)).size).toBe(3);
        expect(s.fake.reactions(1, 1).rows.map((r) => [r.user, r.count])).toEqual([['bob', 3]]);
        // A's screen: 1, 2, 3 as she taps, never the overlay added to the saved set (4+), never a dip when an event lands (2 after 3).
        const seen = (await seenTotals(bob.page)).map(Number);
        expect(seen.at(-1)).toBe(3);
        expect(Math.max(...seen)).toBe(3);
        expect(seen).toEqual([...seen].sort((a, b) => a - b));
      } finally {
        await s.dispose();
      }
    });

    test('drop the ACK at the CS hook → resend, same id, count unchanged', async () => {
      test.setTimeout(120_000);
      const s = await stack();
      try {
        const bob = await s.open(platform, 'bob');
        const alice = await s.open(platform, 'alice');
        // Alice reading the chat (the desktop window does, a headless tab may not) pushes a `read` update to bob; let it land
        // first so the push that is lost below is the react event's.
        await expect.poll(() => s.fake.received.some((f) => f.type === FrameType.Read && f.user === 'alice'), { timeout: 5_000 }).toBe(true).catch(() => undefined);
        await wait(1_000);
        // The batch is applied, but neither its ACK_BATCH nor the push of its react event reaches bob.
        s.fake.swallowAcks('bob');
        s.fake.dropNextBatch('bob');
        await tapHeart(bob.page, message(bob.page, TARGET));
        await expect.poll(() => s.fake.reactions(1, 1).rows.map((r) => r.count)).toEqual([1]);
        await expect(total(message(alice.page, TARGET))).toHaveText('1', { timeout: 15_000 });
        s.fake.swallowAcks('bob', false);
        // No answer in 10 s: the same tap goes again under the same id; the server answers with the first verdict.
        await expect.poll(() => s.fake.reactBatches.length, { timeout: 40_000 }).toBeGreaterThanOrEqual(2);
        const [first, second] = s.fake.reactBatches;
        expect(second).toEqual(first);
        // The resend's ACK names the original seq; its react event was lost on the way and the ACK saves nothing (D1), so the
        // +1 stays, once (never +2), until the event is saved. The fake has no G8 sweeper: the next push leaves a pts hole,
        // and getDifference brings the missing react update with it.
        await expect(total(message(bob.page, TARGET))).toHaveText('1');
        await wait(1_000);
        await expect(total(message(bob.page, TARGET))).toHaveText('1');
        s.fake.push(1, 2, 'after the lost push');
        await expect(message(bob.page, 'after the lost push')).toHaveCount(1, { timeout: 30_000 });
        await expect(message(bob.page, TARGET).getByTestId('message-reacts')).toHaveAttribute('data-status', 'confirmed', { timeout: 30_000 });
        await expect(total(message(bob.page, TARGET))).toHaveText('1');
        await wait(1_000);
        await expect(total(message(bob.page, TARGET))).toHaveText('1');
        await expect(total(message(alice.page, TARGET))).toHaveText('1');
        expect(s.fake.reactions(1, 1)).toMatchObject({ rev: 1, rows: [{ user: 'bob', count: 1 }] });
      } finally {
        await s.dispose();
      }
    });

    test('offline taps then reconnect → getDifference first, then resend, counts right', async () => {
      test.setTimeout(120_000);
      const s = await stack();
      try {
        const bob = await s.open(platform, 'bob');
        await goOffline(s, platform, bob.page);
        s.fake.hold(1, 2, 'said while bob was away');
        await tapHeart(bob.page, message(bob.page, TARGET), 2);
        await expect(total(message(bob.page, TARGET))).toHaveText('2');
        await wait(1_000);
        expect(s.fake.reactBatches).toEqual([]);
        const asksBefore = s.fake.httpAsked.filter((a) => a.user === 'bob').length;
        s.fake.online('bob');
        await expect(message(bob.page, 'said while bob was away')).toHaveCount(1, { timeout: 30_000 });
        await expect.poll(() => s.fake.reactBatches.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
        // The REACT frame left only after bob's getDifference of this connection, in tap order, each tap once.
        const [frame] = s.fake.reactFrames;
        expect(frame!.user).toBe('bob');
        expect(frame!.asks).toBeGreaterThan(asksBefore);
        expect(new Set(ids(s.fake.reactBatches)).size).toBe(2);
        await expect(message(bob.page, TARGET).getByTestId('message-reacts')).toHaveAttribute('data-status', 'confirmed', { timeout: 30_000 });
        await expect(total(message(bob.page, TARGET))).toHaveText('2');
        expect(s.fake.reactions(1, 1).rows.map((r) => [r.user, r.count])).toEqual([['bob', 2]]);
      } finally {
        await s.dispose();
      }
    });

    test('kill the app with pending taps → restart shows sending…, no +1, then real count in ~1 s', async () => {
      test.setTimeout(150_000);
      const s = await stack();
      try {
        const bob = await s.open(platform, 'bob');
        await goOffline(s, platform, bob.page);
        await tapHeart(bob.page, message(bob.page, TARGET), 2);
        await expect(total(message(bob.page, TARGET))).toHaveText('2');
        // The taps are in pending_reacts once the send step ran (300 ms); then the app dies with the server out of reach.
        await wait(1_500);
        await bob.restart();
        await expect(conversation(bob.page)).toBeVisible({ timeout: 30_000 });
        await conversation(bob.page).click();
        await expect(message(bob.page, TARGET)).toHaveCount(1, { timeout: 15_000 });
        await expect(statusOf(platform, bob.page)).not.toHaveAttribute('data-state', 'online');
        // A8: the screen is the database (no +1), and the kept taps are marked "sending…".
        await expect(sending(message(bob.page, TARGET))).toHaveCount(1, { timeout: 15_000 });
        await expect(total(message(bob.page, TARGET))).toHaveCount(0);
        expect(s.fake.reactBatches).toEqual([]);
        s.fake.online('bob');
        await expect(total(message(bob.page, TARGET))).toHaveText('2', { timeout: 30_000 });
        await expect(sending(message(bob.page, TARGET))).toHaveCount(0, { timeout: 10_000 });
        expect(new Set(ids(s.fake.reactBatches)).size).toBe(2);
        expect(s.fake.reactions(1, 1).rows.map((r) => [r.user, r.count])).toEqual([['bob', 2]]);
      } finally {
        await s.dispose();
      }
    });

    test('tap on my unsent message → applied after its ACK (F7)', async () => {
      test.setTimeout(120_000);
      const s = await stack();
      try {
        const bob = await s.open(platform, 'bob');
        await goOffline(s, platform, bob.page);
        await send(bob.page, 'mine, not sent yet');
        const mine = message(bob.page, 'mine, not sent yet');
        await expect(mine).toHaveAttribute('data-state', 'pending');
        await tapHeart(bob.page, mine);
        await expect(total(mine)).toHaveText('1');
        // No server_id yet: the tap stays queued, nothing goes out.
        await wait(1_500);
        expect(s.fake.reactBatches).toEqual([]);
        s.fake.online('bob');
        await expect(mine).toHaveAttribute('data-state', 'sent', { timeout: 30_000 });
        await expect.poll(() => s.fake.reactBatches.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
        const seq = s.fake.stored(1).find((m) => m.body === 'mine, not sent yet')!.seq;
        const [frame] = s.fake.reactFrames;
        expect(frame!.ops.map((i) => i.msg)).toEqual([seq]);
        // The SEND_BATCH was written before the REACT that names its server_id.
        const kinds = s.fake.received.map((f) => f.type);
        expect(kinds.lastIndexOf(FrameType.SendBatch)).toBeLessThan(kinds.indexOf(FrameType.React));
        await expect(mine.getByTestId('message-reacts')).toHaveAttribute('data-status', 'confirmed', { timeout: 15_000 });
        await expect(total(mine)).toHaveText('1');
        expect(s.fake.reactions(1, seq).rows.map((r) => [r.user, r.count])).toEqual([['bob', 1]]);
      } finally {
        await s.dispose();
      }
    });

    test('REJECTED (recalled message) → +1 disappears', async () => {
      test.setTimeout(90_000);
      const s = await stack();
      try {
        const bob = await s.open(platform, 'bob');
        s.fake.recall(1, 1);
        await watchTotals(bob.page, TARGET);
        await tapHeart(bob.page, message(bob.page, TARGET));
        // The +1 shows at once, then the server's REJECTED takes it away: the screen is the database again.
        await expect.poll(() => seenTotals(bob.page)).toEqual(['1']);
        await expect.poll(() => s.fake.reactBatches.length).toBe(1);
        await expect(message(bob.page, TARGET).getByTestId('message-reacts')).toHaveCount(0, { timeout: 15_000 });
        await expect(total(message(bob.page, TARGET))).toHaveCount(0);
        await wait(1_500);
        // Final: not resent, nothing counted, no "sending…".
        expect(s.fake.reactBatches.length).toBe(1);
        expect(s.fake.reactions(1, 1).rows).toEqual([]);
        await expect(sending(message(bob.page, TARGET))).toHaveCount(0);
      } finally {
        await s.dispose();
      }
    });

    test('16 taps in a chat → one batch of 16 (no cap)', async () => {
      test.setTimeout(150_000);
      const s = await stack();
      try {
        const bob = await s.open(platform, 'bob');
        await goOffline(s, platform, bob.page);
        await tapHeart(bob.page, message(bob.page, TARGET), 16);
        await expect(total(message(bob.page, TARGET))).toHaveText('16');
        // Every tap is in pending_reacts (the 300 ms send step ran after the last one); then the network is back.
        await wait(1_000);
        s.fake.online('bob');
        await expect.poll(() => s.fake.reactBatches.length, { timeout: 30_000 }).toBe(1);
        expect(s.fake.reactBatches.map((b) => b.length)).toEqual([16]);
        expect(new Set(ids(s.fake.reactBatches)).size).toBe(16);
        await expect(message(bob.page, TARGET).getByTestId('message-reacts')).toHaveAttribute('data-status', 'confirmed', { timeout: 30_000 });
        await expect(total(message(bob.page, TARGET))).toHaveText('16');
        expect(s.fake.reactions(1, 1).rows.map((r) => [r.user, r.count])).toEqual([['bob', 16]]);
      } finally {
        await s.dispose();
      }
    });

    test('new device (too far) → full reaction list', async () => {
      test.setTimeout(150_000);
      const s = await stack();
      try {
        const bob = await s.open(platform, 'bob');
        const alice = await s.open(platform, 'alice');
        await tapHeart(bob.page, message(bob.page, TARGET), 3);
        await expect(total(message(alice.page, TARGET))).toHaveText('3', { timeout: 15_000 });
        await tapHeart(alice.page, message(alice.page, TARGET), 2);
        await expect(total(message(bob.page, TARGET))).toHaveText('5', { timeout: 15_000 });
        await expect(message(alice.page, TARGET).getByTestId('message-reacts')).toHaveAttribute('data-status', 'confirmed', { timeout: 15_000 });
        const sentBefore = s.fake.reactBatches.length;
        // A new device of bob has no pts: too_far, history rows carry the sets, nothing is sent from it.
        const tooFarBefore = s.fake.httpAsked.filter((a) => a.tooFar).length;
        const fresh = await s.open(platform, 'bob');
        await expect(total(message(fresh.page, TARGET))).toHaveText('5', { timeout: 30_000 });
        expect(s.fake.httpAsked.filter((a) => a.tooFar).length).toBeGreaterThan(tooFarBefore);
        expect(s.fake.reactBatches.length).toBe(sentBefore);
        // The chip only shows: a click on it opens who reacted.
        await message(fresh.page, TARGET).getByRole('button', { name: /^Reactions:/ }).click();
        const rows = fresh.page.getByTestId('reaction-row');
        await expect(rows).toHaveCount(2);
        // The viewer's own row reads "You" (bob on his new device).
        await expect(rows.filter({ hasText: 'You' })).toContainText('3');
        await expect(rows.filter({ hasText: 'alice' })).toContainText('2');
      } finally {
        await s.dispose();
      }
    });
  });
}
