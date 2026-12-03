import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium, expect, test, type Browser, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import { fakeServer } from '../helpers/fake-cs';
import { fakeZlM3 } from '../helpers/fake-zl-m3';
import { signInWeb, webOptions } from '../helpers/web-accounts';
import { launchApp, signInDesktop } from './helpers';

// Reaction states under protocol v11 (SIGNAL + react log pull) and custom reacts (§6.5, §8.14), as a person sees them. Alice wrote the message,
// bob reacts to it. Every flow runs on the desktop (Electron chat process + SQLite) and on the web (the page's Worker + IndexedDB).
//
// What a test can see: the rail's reaction badge (`react-badge`: my messages changed while their chat was closed), the plays on the
// pill (a tap's play host mounting, one per play), and the GET /reacts/log calls the fake chat server received (who asked, for which
// chat, from which seq, how many rows). There is no read marker any more: opening the chat pulls the log and the badge goes. The
// fake CS is at protocol v11: REACT is answered with REACT_ACK_BATCH, the other sockets get REACT_SIGNAL, and its HTTP API holds
// the react catalogue and GET /reacts/log.

type Platform = 'desktop' | 'web';

const assetsDir = path.resolve('.run/web-chat/client');
const TARGET = 'chào bob';
const ELSEWHERE = 'ở chat khác';
const MB = 1024 * 1024;

interface Client {
  readonly page: Page;
  close(): Promise<void>;
}

/** Runs before the app's own scripts on every page: the play counter. */
function installProbes(): void {
  const w = window as unknown as { __plays: number };
  w.__plays = 0;
  const isPlay = (n: Node) => n instanceof Element && (n.matches('[data-testid=reaction-lottie-host][data-clip=tap]') || n.querySelector('[data-testid=reaction-lottie-host][data-clip=tap]') !== null);
  new MutationObserver((records) => {
    for (const r of records) for (const n of Array.from(r.addedNodes)) if (isPlay(n)) w.__plays += 1;
  }).observe(document, { subtree: true, childList: true });
}

async function stack() {
  const media = fakeZlM3();
  await new Promise<void>((resolve) => media.server.listen(0, '127.0.0.1', resolve));
  const mediaUrl = `http://127.0.0.1:${(media.server.address() as AddressInfo).port}`;
  const fake = fakeServer('cs-v1-reaction-states', new Map([[1, [{ seq: 1, body: TARGET }]], [2, [{ seq: 1, body: ELSEWHERE }]]]), {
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
const conversation = (page: Page, conv = 1) => page.getByRole('button', { name: new RegExp(`^Conversation ${conv}\\b`) });
const messages = (page: Page) => page.getByTestId('chat-message');
const message = (page: Page, body: string) => messages(page).filter({ has: page.getByText(body, { exact: true }) });
const total = (msg: Locator) => msg.getByTestId('react-total');
const badge = (page: Page) => page.getByTestId('react-badge');

const plays = (page: Page) => page.evaluate(() => (window as unknown as { __plays: number }).__plays);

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

/** The GET /reacts/log pulls the fake chat server got from one user, in order (`conv`, `since`, `rows` it answered). */
const pullsOf = (s: Stack, user: string) => s.fake.reactLogCalls.filter((p) => p.user === user);

for (const platform of ['desktop', 'web'] as const) {
  test.describe(`v1/5 reaction states on the ${platform}`, () => {
    test('taps while the chat is closed: one badge and no pull; opened: the pull brings the count, the badge goes, one play', async () => {
      test.setTimeout(150_000);
      const s = await stack();
      try {
        const alice = await s.open(platform, 'alice');
        const bob = await s.open(platform, 'bob');
        // Alice leaves the chat for another one: its SIGNALs now only mark the message stale (R1).
        await conversation(alice.page, 2).click();
        await tapHeart(bob.page, message(bob.page, TARGET), 10);
        await expect(total(message(bob.page, TARGET))).toHaveText('10', { timeout: 15_000 });
        // One message changed, so +1 on the badge (not +10), and nothing is pulled or played for a chat nobody looks at.
        await expect(badge(alice.page)).toHaveText('1', { timeout: 15_000 });
        await pause(1_500);
        expect(pullsOf(s, 'alice').filter((p) => p.conv === 1)).toHaveLength(0);
        expect(await plays(alice.page)).toBe(0);
        // Opening it pulls the chat's log: the count shows, the badge goes, the tap plays once.
        await conversation(alice.page, 1).click();
        await expect(total(message(alice.page, TARGET))).toHaveText('10', { timeout: 15_000 });
        await expect(badge(alice.page)).toHaveCount(0, { timeout: 15_000 });
        await expect.poll(() => plays(alice.page)).toBe(1);
        const opened = pullsOf(s, 'alice').filter((p) => p.conv === 1);
        expect(opened.length).toBeGreaterThan(0);
        // The first pull of the chat brings the log rows the closed chat missed (the 10 taps).
        expect(opened.some((p) => p.rows >= 10)).toBe(true);
        await pause(1_500);
        expect(await plays(alice.page)).toBe(1);
      } finally {
        await s.dispose();
      }
    });

    test('taps while the chat is open: the SIGNALs become pulls of the chat log, no badge, one play', async () => {
      test.setTimeout(150_000);
      const s = await stack();
      try {
        const alice = await s.open(platform, 'alice');
        const bob = await s.open(platform, 'bob');
        const before = pullsOf(s, 'alice').length;
        await tapHeart(bob.page, message(bob.page, TARGET), 10);
        await expect(total(message(alice.page, TARGET))).toHaveText('10', { timeout: 15_000 });
        await expect(badge(alice.page)).toHaveCount(0);
        await expect.poll(() => plays(alice.page)).toBe(1);
        const pulled = pullsOf(s, 'alice').slice(before).filter((p) => p.conv === 1);
        expect(pulled.length).toBeGreaterThan(0);
        // Every row the pulls brought is a tap on the one message: the chat's log has nothing else in it.
        expect(pulled.reduce((n, p) => n + p.rows, 0)).toBeGreaterThanOrEqual(10);
        expect(new Set(s.fake.reactLogRows(1).map((r) => r.msg))).toEqual(new Set([1]));
        // The server sees no read marker from anyone: REACT_READ is gone.
        expect(s.fake.received.some((f) => f.type === 32)).toBe(false);
      } finally {
        await s.dispose();
      }
    });

    test('my own reaction from my other device shows on the pill only: no badge, even while the chat is closed', async () => {
      test.setTimeout(150_000);
      const s = await stack();
      try {
        const laptop = await s.open(platform, 'alice');
        const phone = await s.open(platform, 'alice');
        await conversation(laptop.page, 2).click();
        await tapHeart(phone.page, message(phone.page, TARGET), 1);
        await expect(total(message(phone.page, TARGET))).toHaveText('1', { timeout: 15_000 });
        await pause(2_000);
        await expect(badge(laptop.page)).toHaveCount(0);
        await conversation(laptop.page, 1).click();
        await expect(total(message(laptop.page, TARGET))).toHaveText('1', { timeout: 15_000 });
        await expect(badge(laptop.page)).toHaveCount(0);
      } finally {
        await s.dispose();
      }
    });

    test('a new device of the author finds the reactions in history: nothing replays and there is no badge', async () => {
      test.setTimeout(150_000);
      const s = await stack();
      try {
        const bob = await s.open(platform, 'bob');
        await tapHeart(bob.page, message(bob.page, TARGET), 3);
        await expect(total(message(bob.page, TARGET))).toHaveText('3', { timeout: 15_000 });
        // All three taps are in one batch; history is only history once the server has them.
        await expect.poll(() => s.fake.reactions(1, 1).rev, { timeout: 15_000 }).toBe(3);
        const fresh = await s.open(platform, 'alice');
        await expect(total(message(fresh.page, TARGET))).toHaveText('3', { timeout: 30_000 });
        await pause(2_000);
        await expect(badge(fresh.page)).toHaveCount(0);
        expect(await plays(fresh.page)).toBe(0);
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
