import path from 'node:path';
import { chromium, expect, test, type Browser, type ElectronApplication, type Page } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import { fakeServer } from '../helpers/fake-cs';
import { signInWeb, webOptions } from '../helpers/web-accounts';
import { launchApp, signInDesktop } from './helpers';

// v1/1 sync (spec §6.3, F4–F6, G7): getDifference over HTTP, MSG_BATCH pushes, the inbound queue's gap fill, and the
// too_far reload with history 50 per page. Every flow runs on the desktop (Electron chat process + SQLite) and on the
// web (the page's Worker + IndexedDB, getDifference and history through the bridge's /api routes).
//
// The chat server is the in-repo fake CS at protocol v5 with its HTTP API on (GET /difference, GET /history), the
// too_far snapshot for pts 0, and two test-only hooks that stand in for a lossy network: `dropNextBatch` loses one
// MSG_BATCH to a user, `offline` drops a user's connections and refuses new ones until `online`.

type FakeHistory = Parameters<typeof fakeServer>[1];
type Platform = 'desktop' | 'web';

const assetsDir = path.resolve('.run/web-chat/client');

interface Client {
  page: Page;
  close(): Promise<void>;
}

/** One fake CS (with HTTP and too_far) and, for the web, the bridge in front of it and one Chromium. */
async function stack(history: FakeHistory) {
  const fake = fakeServer('cs-v1', history, { http: true, fanout: true, tooFar: true });
  const port = await fake.listen();
  const server = `127.0.0.1:${port}`;
  let bridge: Awaited<ReturnType<typeof startWebServer>> | null = null;
  let browser: Browser | null = null;
  const apps: ElectronApplication[] = [];
  return {
    fake,
    /** Signs `login` in on a new device (a fresh profile) and waits until it is caught up. */
    async open(platform: Platform, login: string): Promise<Client> {
      if (platform === 'desktop') {
        const { app, page } = await launchApp({ chatPort: port });
        apps.push(app);
        await signInDesktop(page, login);
        await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 20_000 });
        return { page, close: () => app.close() };
      }
      bridge ??= await startWebServer(webOptions(server, assetsDir, fake.httpUrl));
      browser ??= await chromium.launch({ headless: true });
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await context.newPage();
      await page.goto(bridge.url);
      await signInWeb(page, login);
      await expect(page.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 20_000 });
      return { page, close: () => context.close() };
    },
    async dispose() {
      for (const app of apps) await app.close().catch(() => undefined);
      await browser?.close();
      await bridge?.close();
      await fake.close();
    },
  };
}

const statusOf = (platform: Platform, page: Page) => page.getByTestId(platform === 'desktop' ? 'chat-status' : 'web-status');
const conversation = (page: Page, convId: number) => page.getByRole('navigation', { name: 'Conversations' }).getByRole('button', { name: new RegExp(`^Conversation ${convId}\\b`) });
const messages = (page: Page) => page.getByTestId('chat-message');
const message = (page: Page, body: string) => messages(page).filter({ has: page.getByText(body, { exact: true }) });

/** The bodies shown, in order, that match `pattern` (the body element only: no sender name or time). */
async function bodies(page: Page, pattern: RegExp): Promise<string[]> {
  const texts = await messages(page).locator('.chat-body').allTextContents();
  return texts.filter((t) => pattern.test(t));
}

const range = (from: number, to: number, body: (n: number) => string) => Array.from({ length: to - from + 1 }, (_, i) => ({ seq: from + i, body: body(from + i) }));

for (const platform of ['desktop', 'web'] as const) {
  test.describe(`v1 sync on the ${platform}`, () => {
    test('offline catch-up: 30 sent while offline all show in order after one getDifference loop', async () => {
      test.setTimeout(120_000);
      const s = await stack(new Map([[1, [{ seq: 1, body: 'before going offline' }]]]));
      try {
        const bob = await s.open(platform, 'bob');
        await conversation(bob.page, 1).click();
        await expect(message(bob.page, 'before going offline')).toHaveCount(1);

        s.fake.offline('bob');
        await expect(statusOf(platform, bob.page)).not.toHaveAttribute('data-state', 'online');
        // alice sends 30 while bob is offline: they only reach the update log.
        for (let n = 1; n <= 30; n++) s.fake.hold(1, n + 1, `offline ${n}`);
        const mark = s.fake.httpAsked.length;
        s.fake.online('bob');

        await expect(message(bob.page, 'offline 30')).toHaveCount(1, { timeout: 45_000 });
        expect(await bodies(bob.page, /offline \d+/)).toEqual(Array.from({ length: 30 }, (_, i) => `offline ${i + 1}`));
        await expect(statusOf(platform, bob.page)).toHaveAttribute('data-state', 'online');
        // One loop: a single request from the reconnect, whose page held all 30 (more: false).
        const asked = s.fake.httpAsked.slice(mark).filter((a) => a.user === 'bob');
        expect(asked).toHaveLength(1);
        expect(asked[0]).toMatchObject({ more: false, tooFar: false });
      } finally {
        await s.dispose();
      }
    });

    test('missing message fills in above: a lost MSG_BATCH is fetched by getDifference within about a second', async () => {
      test.setTimeout(90_000);
      const s = await stack(new Map([[1, range(1, 62, (n) => `msg ${n}`)]]));
      try {
        const bob = await s.open(platform, 'bob');
        await conversation(bob.page, 1).click();
        await expect(message(bob.page, 'msg 62')).toHaveCount(1);
        // When each of 63 and 64 first shows.
        await bob.page.evaluate(() => {
          const seen: Record<string, number> = {};
          (window as unknown as { seen: Record<string, number> }).seen = seen;
          const look = () => {
            for (const el of Array.from(document.querySelectorAll('[data-testid="chat-message"] .chat-body'))) {
              const m = /^msg (63|64)$/.exec(el.textContent ?? '');
              if (m && seen[m[1]!] === undefined) seen[m[1]!] = performance.now();
            }
          };
          new MutationObserver(look).observe(document.body, { childList: true, subtree: true, characterData: true });
        });
        const mark = s.fake.httpAsked.length;
        s.fake.dropNextBatch('bob');
        s.fake.push(1, 63, 'msg 63');
        s.fake.push(1, 64, 'msg 64');

        await expect(message(bob.page, 'msg 64')).toHaveCount(1);
        await expect(message(bob.page, 'msg 63')).toHaveCount(1, { timeout: 5_000 });
        const seen = await bob.page.evaluate(() => (window as unknown as { seen: Record<string, number> }).seen);
        // 64 showed first (applied at once, pts held), then 63 came from getDifference after the 500 ms gap timer.
        expect(seen['64']).toBeLessThan(seen['63']!);
        expect(seen['63']! - seen['64']!).toBeLessThan(1_500);
        expect((await bodies(bob.page, /msg \d+/)).slice(-3)).toEqual(['msg 62', 'msg 63', 'msg 64']);
        const asked = s.fake.httpAsked.slice(mark).filter((a) => a.user === 'bob');
        expect(asked.length).toBeGreaterThanOrEqual(1);
      } finally {
        await s.dispose();
      }
    });

    test('two devices: a message sent from one shows on the other through MSG_BATCH', async () => {
      test.setTimeout(120_000);
      const s = await stack(new Map([[1, [{ seq: 1, sender: 'bob', body: 'hi alice' }]]]));
      try {
        const laptop = await s.open(platform, 'alice');
        const phone = await s.open(platform, 'alice');
        expect(new Set(s.fake.connected().filter((c) => c.user === 'alice').map((c) => c.device)).size).toBe(2);
        await conversation(laptop.page, 1).click();
        await conversation(phone.page, 1).click();
        await expect(message(phone.page, 'hi alice')).toHaveCount(1);

        const body = `from the laptop ${crypto.randomUUID().slice(0, 8)}`;
        const mark = s.fake.httpAsked.length;
        const input = laptop.page.getByLabel('Message', { exact: true });
        await input.fill(body);
        await input.press('Enter');
        await expect(message(laptop.page, body)).toHaveAttribute('data-state', 'sent');
        await expect(message(phone.page, body)).toHaveCount(1, { timeout: 5_000 });
        // Pushed, not fetched: neither device needed a getDifference for it.
        expect(s.fake.httpAsked.slice(mark).filter((a) => a.user === 'alice')).toEqual([]);
      } finally {
        await s.dispose();
      }
    });

    test('new device too far: the chat list shows previews, a chat opens on its newest 50, scrolling up loads 50 more', async () => {
      test.setTimeout(120_000);
      const s = await stack(new Map([
        [1, range(1, 120, (n) => `history ${n}`)],
        [2, [{ seq: 1, body: 'two, first' }, { seq: 2, body: 'two, last' }]],
        [3, [{ seq: 1, body: 'three, only' }]],
      ]));
      try {
        const bob = await s.open(platform, 'bob');
        // pts 0 gets the too_far snapshot; the newest page of each listed chat loads after catch-up, unopened.
        expect(s.fake.httpAsked.filter((a) => a.user === 'bob')[0]).toMatchObject({ pts: 0, tooFar: true });
        await expect(conversation(bob.page, 1)).toContainText('history 120', { timeout: 15_000 });
        await expect(conversation(bob.page, 2)).toContainText('two, last');
        await expect(conversation(bob.page, 3)).toContainText('three, only');

        await conversation(bob.page, 1).click();
        await expect(messages(bob.page)).toHaveCount(50);
        expect(await bodies(bob.page, /history \d+/)).toEqual(Array.from({ length: 50 }, (_, i) => `history ${71 + i}`));

        // Scrolling to the top asks for the page before the oldest shown.
        await bob.page.getByRole('log', { name: 'Messages' }).evaluate((el) => { el.scrollTop = 0; });
        await expect(messages(bob.page)).toHaveCount(100, { timeout: 10_000 });
        expect(await bodies(bob.page, /history \d+/)).toEqual(Array.from({ length: 100 }, (_, i) => `history ${21 + i}`));
        expect(s.fake.historyAsked).toContainEqual([1, 71]);
      } finally {
        await s.dispose();
      }
    });
  });
}
