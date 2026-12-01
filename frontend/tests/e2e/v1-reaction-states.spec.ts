import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium, expect, test, type Browser, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import { fakeServer } from '../helpers/fake-cs';
import { fakeZlM3 } from '../helpers/fake-zl-m3';
import { signInWeb, webOptions } from '../helpers/web-accounts';
import { launchApp, signInDesktop } from './helpers';

// v1/5 reaction states (spec §6.6 C2–C6, G13, F8) and custom reacts (§6.5, §8.14), as a person sees them. Alice wrote the message,
// bob reacts to it. Every flow runs on the desktop (Electron chat process + SQLite) and on the web (the page's Worker + IndexedDB).
//
// What a test can see: the rail's reaction badge (`react-badge`), the notifications the page raised (`window.Notification` is a
// recording stub that says "granted", §8.7), the plays on the pill (a tap's play host mounting, one per play), and the REACT_READ
// frames the fake chat server received (who sent them, which message, which rev). "The window is hidden" is a stub of
// `document.visibilityState` / `hasFocus()` that a test flips, with the same `visibilitychange` / `focus` events the page listens to.
// The fake CS is at protocol v9: REACT_READ is answered with READ_ACK {react} and lands as a `react_read` update in the reader's
// own log (their other devices apply it as read, everyone else sees an empty read); its HTTP API holds the react catalogue.

type Platform = 'desktop' | 'web';

const assetsDir = path.resolve('.run/web-chat/client');
const TARGET = 'chào bob';
const SECOND = 'zwei';
const MB = 1024 * 1024;

interface Client {
  readonly page: Page;
  close(): Promise<void>;
}

/** Runs before the app's own scripts on every page: the window stub, the notification recorder and the play counter. */
function installProbes(): void {
  const w = window as unknown as { __hidden: boolean; __notes: { title: string; tag?: string }[]; __plays: number };
  w.__hidden = false;
  w.__notes = [];
  w.__plays = 0;
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (w.__hidden ? 'hidden' : 'visible') });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => w.__hidden });
  document.hasFocus = () => !w.__hidden;
  class Note {
    static permission = 'granted' as const;
    onclick: (() => void) | null = null;
    constructor(title: string, options?: { tag?: string }) {
      w.__notes.push({ title, ...(options?.tag && { tag: options.tag }) });
    }
    close() {}
  }
  Object.defineProperty(window, 'Notification', { configurable: true, writable: true, value: Note });
  const isPlay = (n: Node) => n instanceof Element && (n.matches('[data-testid=reaction-lottie-host][data-clip=tap]') || n.querySelector('[data-testid=reaction-lottie-host][data-clip=tap]') !== null);
  new MutationObserver((records) => {
    for (const r of records) for (const n of Array.from(r.addedNodes)) if (isPlay(n)) w.__plays += 1;
  }).observe(document, { subtree: true, childList: true });
}

async function stack() {
  const media = fakeZlM3();
  await new Promise<void>((resolve) => media.server.listen(0, '127.0.0.1', resolve));
  const mediaUrl = `http://127.0.0.1:${(media.server.address() as AddressInfo).port}`;
  const fake = fakeServer('cs-v1-reaction-states', new Map([[1, [{ seq: 1, body: TARGET }]]]), {
    http: true, fanout: true, tooFar: true, media: mediaUrl, record: media.record,
  });
  const port = await fake.listen();
  let bridge: Awaited<ReturnType<typeof startWebServer>> | null = null;
  let browser: Browser | null = null;
  const apps: ElectronApplication[] = [];
  return {
    fake,
    /** Signs `login` in on a new device (a fresh profile) with the conversation 1 open, window visible. */
    async open(platform: Platform, login: string): Promise<Client> {
      let client: Client;
      if (platform === 'desktop') {
        const first = await launchApp({ chatPort: port });
        apps.push(first.app);
        await first.page.addInitScript(installProbes);
        await first.page.reload();
        await first.page.waitForLoadState('domcontentloaded');
        await signInDesktop(first.page, login);
        client = { page: first.page, close: () => first.app.close() };
      } else {
        bridge ??= await startWebServer(webOptions(`127.0.0.1:${port}`, assetsDir, fake.httpUrl));
        browser ??= await chromium.launch({ headless: true });
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        await context.addInitScript(installProbes);
        const page = await context.newPage();
        await page.goto(bridge.url);
        await signInWeb(page, login);
        client = { page, close: () => context.close() };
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
      await new Promise((resolve) => media.server.close(resolve));
    },
  };
}

type Stack = Awaited<ReturnType<typeof stack>>;

const statusOf = (platform: Platform, page: Page) => page.getByTestId(platform === 'desktop' ? 'chat-status' : 'web-status');
const conversation = (page: Page) => page.getByRole('button', { name: /^Conversation 1\b/ });
const messages = (page: Page) => page.getByTestId('chat-message');
const message = (page: Page, body: string) => messages(page).filter({ has: page.getByText(body, { exact: true }) });
const total = (msg: Locator) => msg.getByTestId('react-total');
const badge = (page: Page) => page.getByTestId('react-badge');

const notes = (page: Page) => page.evaluate(() => (window as unknown as { __notes: unknown[] }).__notes.length);
const plays = (page: Page) => page.evaluate(() => (window as unknown as { __plays: number }).__plays);

/** The window is on screen and focused (true) or hidden behind another one (false): what the page reads and the events it listens to. */
async function setActive(page: Page, active: boolean) {
  await page.evaluate((a) => {
    (window as unknown as { __hidden: boolean }).__hidden = !a;
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event(a ? 'focus' : 'blur'));
  }, active);
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Opens the picker on a message (when it is not open): Zalo PC opens it on hover, else the button does. */
async function openPicker(page: Page, msg: Locator) {
  const menu = page.getByRole('menu', { name: 'Pick a reaction' });
  if (await menu.isVisible()) return;
  await msg.locator('.chat-bubble').hover();
  if (!(await menu.isVisible())) await msg.getByRole('button', { name: 'React to message' }).click();
  await expect(menu).toBeVisible();
}

async function tapHeart(page: Page, msg: Locator, times = 1) {
  await openPicker(page, msg);
  await page.getByRole('menuitem', { name: 'Heart' }).evaluate((el, n) => { for (let i = 0; i < n; i++) (el as HTMLElement).click(); }, times);
  // The picker stays open after a tap; close it, or the next tap on another message would land on this one.
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu', { name: 'Pick a reaction' })).toBeHidden();
}

async function removeMine(page: Page, msg: Locator) {
  await openPicker(page, msg);
  await page.getByRole('menuitem', { name: 'Remove my reactions' }).click();
}

const readsFrom = (s: Stack, device?: string) => s.fake.reactReadFrames.filter((f) => device === undefined || f.device === device);

for (const platform of ['desktop', 'web'] as const) {
  test.describe(`v1/5 reaction states on the ${platform}`, () => {
    test('ten taps while the window is hidden: one badge, one notify, no play; opened: one play, badge 0, one READ; a later tap starts again', async () => {
      test.setTimeout(150_000);
      const s = await stack();
      try {
        const alice = await s.open(platform, 'alice');
        const bob = await s.open(platform, 'bob');
        await setActive(alice.page, false);
        await tapHeart(bob.page, message(bob.page, TARGET), 10);
        await expect(total(message(bob.page, TARGET))).toHaveText('10', { timeout: 15_000 });
        // C2: unread, +1 on the badge (not +10), one notification (C3), nothing played or read while nobody looks.
        await expect(badge(alice.page)).toHaveText('1', { timeout: 15_000 });
        await expect(badge(alice.page)).toHaveCount(1);
        await expect.poll(() => notes(alice.page)).toBe(1);
        await pause(1_500);
        expect(await notes(alice.page)).toBe(1);
        expect(await plays(alice.page)).toBe(0);
        expect(readsFrom(s)).toHaveLength(0);
        const rev = s.fake.reactions(1, 1).rev;
        expect(rev).toBe(10);
        // C4 → C5 → C6: the window comes back, the pill is seen: one play, the badge goes, one READ for the newest rev.
        await setActive(alice.page, true);
        await expect(badge(alice.page)).toHaveCount(0, { timeout: 15_000 });
        await expect.poll(() => plays(alice.page)).toBe(1);
        await expect.poll(() => readsFrom(s).length).toBe(1);
        expect(readsFrom(s)[0]!.items).toEqual([{ conv_id: 1, server_id: 1, rev }]);
        await pause(1_500);
        expect(await plays(alice.page)).toBe(1);
        expect(readsFrom(s)).toHaveLength(1);
        // After read: a new reaction is unread again (C6 → C2), with no second notification inside the hour (R9).
        await setActive(alice.page, false);
        await tapHeart(bob.page, message(bob.page, TARGET), 1);
        await expect(badge(alice.page)).toHaveText('1', { timeout: 15_000 });
        await pause(1_000);
        expect(await notes(alice.page)).toBe(1);
        await setActive(alice.page, true);
        await expect(badge(alice.page)).toHaveCount(0, { timeout: 15_000 });
        await expect.poll(() => plays(alice.page)).toBe(2);
        await expect.poll(() => readsFrom(s).length).toBe(2);
        expect(readsFrom(s)[1]!.items).toEqual([{ conv_id: 1, server_id: 1, rev: rev + 1 }]);
      } finally {
        await s.dispose();
      }
    });

    test('a removed reaction takes its badge away, with no play and no READ', async () => {
      test.setTimeout(150_000);
      const s = await stack();
      try {
        const alice = await s.open(platform, 'alice');
        const bob = await s.open(platform, 'bob');
        s.fake.push(1, 2, SECOND);
        await expect(message(alice.page, SECOND)).toBeVisible({ timeout: 15_000 });
        await expect(message(bob.page, SECOND)).toBeVisible({ timeout: 15_000 });
        await setActive(alice.page, false);
        await tapHeart(bob.page, message(bob.page, TARGET), 1);
        await tapHeart(bob.page, message(bob.page, SECOND), 1);
        await expect(badge(alice.page)).toHaveText('2', { timeout: 15_000 });
        await removeMine(bob.page, message(bob.page, SECOND));
        await expect(badge(alice.page)).toHaveText('1', { timeout: 15_000 });
        await setActive(alice.page, true);
        await expect(badge(alice.page)).toHaveCount(0, { timeout: 15_000 });
        await expect.poll(() => plays(alice.page)).toBe(1);
        await expect.poll(() => readsFrom(s).length).toBe(1);
        // Only the message that still has bob's reaction is read; the removed one has nothing to read.
        expect(readsFrom(s)[0]!.items.map((i) => i.server_id)).toEqual([1]);
        await pause(1_500);
        expect(await plays(alice.page)).toBe(1);
        expect(readsFrom(s)).toHaveLength(1);
      } finally {
        await s.dispose();
      }
    });

    test('read on my other device first: the laptop clears its badge from the react_read update (via getDifference), plays nothing and never sends the READ', async () => {
      test.setTimeout(150_000);
      const s = await stack();
      try {
        const laptop = await s.open(platform, 'alice');
        const phone = await s.open(platform, 'alice');
        const bob = await s.open(platform, 'bob');
        await setActive(laptop.page, false);
        await setActive(phone.page, false);
        await tapHeart(bob.page, message(bob.page, TARGET), 1);
        // Both of my devices saw the reaction as unread; nobody has read it yet.
        await expect(badge(laptop.page)).toHaveText('1', { timeout: 15_000 });
        await expect(badge(phone.page)).toHaveText('1', { timeout: 15_000 });
        expect(readsFrom(s)).toHaveLength(0);
        const asks = s.fake.httpAsked.filter((a) => a.user === 'alice').length;
        // The next push to alice is the laptop's copy of the phone's react_read (the phone itself is answered by READ_ACK, not a push):
        // it is lost on the way, so only getDifference can bring it (a later push shows the gap).
        s.fake.dropNextBatch('alice', 1);
        // The phone comes on screen: it plays and reads.
        await setActive(phone.page, true);
        await expect.poll(() => readsFrom(s).length).toBe(1);
        await expect.poll(() => plays(phone.page)).toBe(1);
        const phoneDevice = readsFrom(s)[0]!.device;
        await pause(1_000);
        await expect(badge(laptop.page)).toHaveCount(1);
        // One more event, so a gap shows in the laptop's pts.
        s.fake.push(1, 2, SECOND);
        await expect(badge(laptop.page)).toHaveCount(0, { timeout: 20_000 });
        expect(s.fake.httpAsked.filter((a) => a.user === 'alice').length).toBeGreaterThanOrEqual(asks);
        await setActive(laptop.page, true);
        await pause(2_000);
        expect(await plays(laptop.page)).toBe(0);
        // The laptop never sent a READ: the only one came from the phone.
        expect(readsFrom(s)).toHaveLength(1);
        expect(readsFrom(s).every((f) => f.device === phoneDevice)).toBe(true);
        expect(await plays(phone.page)).toBe(1);
      } finally {
        await s.dispose();
      }
    });

    test('my own reaction from my other device shows on the pill only: no badge, no notify, no play, no READ', async () => {
      test.setTimeout(150_000);
      const s = await stack();
      try {
        const laptop = await s.open(platform, 'alice');
        const phone = await s.open(platform, 'alice');
        await setActive(laptop.page, false);
        await tapHeart(phone.page, message(phone.page, TARGET), 1);
        await expect(total(message(laptop.page, TARGET))).toHaveText('1', { timeout: 15_000 });
        await pause(1_500);
        await expect(badge(laptop.page)).toHaveCount(0);
        expect(await notes(laptop.page)).toBe(0);
        await setActive(laptop.page, true);
        await pause(1_500);
        expect(await plays(laptop.page)).toBe(0);
        expect(readsFrom(s)).toHaveLength(0);
      } finally {
        await s.dispose();
      }
    });

    test('a new device of the author finds the reactions in history: nothing replays, no badge, nothing is read', async () => {
      test.setTimeout(150_000);
      const s = await stack();
      try {
        const bob = await s.open(platform, 'bob');
        await tapHeart(bob.page, message(bob.page, TARGET), 3);
        await expect(total(message(bob.page, TARGET))).toHaveText('3', { timeout: 15_000 });
        // Bob's screen counts at once; his taps reach the server one op per 600 ms. History is only history once all three are saved:
        // a tap still on its way when alice signs in is a new reaction to her (unread, notified), which is another test.
        await expect.poll(() => s.fake.reactions(1, 1).rev, { timeout: 15_000 }).toBe(3);
        const fresh = await s.open(platform, 'alice');
        await expect(total(message(fresh.page, TARGET))).toHaveText('3', { timeout: 30_000 });
        await pause(2_000);
        await expect(badge(fresh.page)).toHaveCount(0);
        expect(await notes(fresh.page)).toBe(0);
        expect(await plays(fresh.page)).toBe(0);
        expect(readsFrom(s)).toHaveLength(0);
      } finally {
        await s.dispose();
      }
    });

    test('custom reacts: a 9 MB SVG appears in My reacts and bob sees it after a placeholder; 11 MB is refused; the same file twice is one react; a replace is downloaded again', async () => {
      test.setTimeout(240_000);
      const s = await stack();
      try {
        const alice = await s.open(platform, 'alice');
        const bob = await s.open(platform, 'bob');
        // An SVG of one coloured square, padded to size with a comment.
        const svg = (size: number, fill: number) => {
          const head = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#${String(fill).repeat(6)}"/><!--`;
          const tail = '--></svg>';
          return Buffer.concat([Buffer.from(head), Buffer.alloc(size - head.length - tail.length, 'a'), Buffer.from(tail)]);
        };
        const mine = async (msg: Locator) => {
          await openPicker(alice.page, msg);
          // The redesigned picker keeps "My reacts" in its full panel; the chevron opens it when the bar is collapsed.
          const more = alice.page.getByRole('button', { name: 'More reacts' });
          if (await more.isVisible()) await more.click();
          await alice.page.getByRole('tab', { name: 'My reacts' }).click();
        };
        const pick = async (msg: Locator, open: () => Promise<void>, file: { name: string; mimeType: string; buffer: Buffer }) => {
          await mine(msg);
          await open();
          const dialog = alice.page.getByRole('dialog', { name: /custom react|Replace react/i });
          await dialog.locator('input[type=file]').setInputFiles(file);
          return dialog;
        };
        const target = message(alice.page, TARGET);
        const add = () => alice.page.getByRole('menuitem', { name: 'Add custom react' }).click();
        const wave = svg(9 * MB, 1);

        // A 9 MB SVG: uploaded in chunks with purpose react, then POST /reacts/custom; it shows in My reacts.
        let dialog = await pick(target, add, { name: 'wave.svg', mimeType: 'image/svg+xml', buffer: wave });
        await dialog.getByRole('button', { name: 'Upload' }).click();
        await expect.poll(() => s.fake.reactCatalogue.length, { timeout: 90_000 }).toBe(1);
        const react = s.fake.reactCatalogue[0]!;
        expect(react).toMatchObject({ owner: 'alice', name: 'wave', rev: 1, renderer: 'svg' });
        await mine(target);
        await expect(alice.page.getByRole('menuitem', { name: 'wave' })).toBeVisible({ timeout: 30_000 });

        // Bob sees it on a message: a placeholder until his device has downloaded the still, then the image.
        s.fake.stillDelayMs = 2_500;
        await alice.page.getByRole('menuitem', { name: 'wave' }).click();
        const pill = message(bob.page, TARGET).locator(`[data-react-key="${react.key}"]`);
        await expect(pill.locator('[data-react-placeholder]')).toBeVisible({ timeout: 20_000 });
        await expect(pill.locator('img')).toBeVisible({ timeout: 30_000 });
        await expect(pill.locator('[data-react-placeholder]')).toHaveCount(0);
        expect(s.fake.stillGets.filter((g) => g.user === 'bob')).toHaveLength(1);

        // 11 MB: refused before a byte leaves the device.
        const uploadsBefore = s.fake.customPosts.length;
        dialog = await pick(target, add, { name: 'big.svg', mimeType: 'image/svg+xml', buffer: svg(11 * MB, 2) });
        await expect(dialog.getByRole('alert')).toContainText('larger than 10 MB');
        await expect(dialog.getByRole('button', { name: 'Upload' })).toBeDisabled();
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        expect(s.fake.customPosts).toHaveLength(uploadsBefore);
        expect(s.fake.reactCatalogue).toHaveLength(1);

        // The same file again (another name): the server answers with the react it already has.
        dialog = await pick(target, add, { name: 'wave again.svg', mimeType: 'image/svg+xml', buffer: wave });
        await dialog.getByRole('button', { name: 'Upload' }).click();
        await expect.poll(() => s.fake.customPosts.length, { timeout: 60_000 }).toBe(uploadsBefore + 1);
        await expect(dialog).toHaveCount(0, { timeout: 30_000 });
        expect(s.fake.reactCatalogue).toHaveLength(1);
        await mine(target);
        await expect(alice.page.getByRole('menuitem', { name: /^wave/ })).toHaveCount(1);

        // Replace: the same key at rev 2 with new bytes; bob learns it on his next catalogue fetch and downloads the new still.
        const replace = () => alice.page.getByRole('button', { name: 'Replace wave' }).click();
        dialog = await pick(target, replace, { name: 'wave.svg', mimeType: 'image/svg+xml', buffer: svg(8 * MB, 3) });
        await dialog.getByRole('button', { name: 'Upload' }).click();
        await expect.poll(() => s.fake.reactCatalogue[0]!.rev, { timeout: 90_000 }).toBe(2);
        const replaced = s.fake.reactCatalogue[0]!;
        expect(replaced.key).toBe(react.key);
        expect(replaced.still).not.toBe(react.still);
        s.fake.offline('bob');
        await expect(statusOf(platform, bob.page)).not.toHaveAttribute('data-state', 'online', { timeout: 15_000 });
        s.fake.online('bob');
        await expect(statusOf(platform, bob.page)).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
        await expect.poll(() => s.fake.stillGets.filter((g) => g.user === 'bob' && g.id === replaced.still).length, { timeout: 30_000 }).toBe(1);
        await expect(pill.locator('img')).toBeVisible({ timeout: 30_000 });
        await expect(pill.locator('[data-react-placeholder]')).toHaveCount(0);
      } finally {
        await s.dispose();
      }
    });
  });
}
