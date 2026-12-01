import path from 'node:path';
import { chromium, expect, test, type Browser, type ElectronApplication, type Page } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import { fakeServer } from '../helpers/fake-cs';
import { signInWeb, webOptions } from '../helpers/web-accounts';
import { launchApp, signInDesktop } from './helpers';

// v1/6 send status UI (spec §6.3, R1–R3, G10): 🕒 "Sending…", "Waiting for network", the "Sending too fast" toast, failed
// (tap to retry), Storage full and an engine that died with handed-but-unsaved messages. Every flow runs on the desktop
// (Electron chat process + SQLite) and on the web (the page's Worker + IndexedDB, behind the bridge).
//
// The chat server is the in-repo fake CS with its HTTP API on. Test-only hooks stand in for the network: `offline` /
// `online` drop and refuse a user's connections, `swallowAcks` writes a batch but loses its ACK_BATCH, and `sendRate`
// is the CS's per-device send limit.

type Platform = 'desktop' | 'web';

const assetsDir = path.resolve('.run/web-chat/client');
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Client {
  page: Page;
  app: ElectronApplication | null;
  close(): Promise<void>;
}

async function stack(opts: { sendRate?: { perSec: number; burst: number } } = {}) {
  const fake = fakeServer('cs-v1-ui', new Map([[1, [{ seq: 1, body: 'chào bob' }]]]), {
    http: true, fanout: true,
    ...(opts.sendRate && { sendRate: opts.sendRate }),
  });
  const port = await fake.listen();
  let bridge: Awaited<ReturnType<typeof startWebServer>> | null = null;
  let browser: Browser | null = null;
  const apps: ElectronApplication[] = [];
  return {
    fake,
    async open(platform: Platform, login = 'bob'): Promise<Client> {
      if (platform === 'desktop') {
        const { app, page } = await launchApp({ chatPort: port });
        apps.push(app);
        await signInDesktop(page, login);
        await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 20_000 });
        await page.getByRole('button', { name: /^Conversation 1\b/ }).click();
        return { page, app, close: () => app.close() };
      }
      bridge ??= await startWebServer(webOptions(`127.0.0.1:${port}`, assetsDir, fake.httpUrl));
      browser ??= await chromium.launch({ headless: true });
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await context.newPage();
      await page.goto(bridge.url);
      await signInWeb(page, login);
      await expect(page.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 20_000 });
      await page.getByRole('button', { name: /^Conversation 1\b/ }).click();
      return { page, app: null, close: () => context.close() };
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
const composer = (page: Page) => page.getByLabel('Message', { exact: true });
const messages = (page: Page) => page.getByTestId('chat-message');
const message = (page: Page, body: string) => messages(page).filter({ has: page.getByText(body, { exact: true }) });
const tick = (page: Page, body: string) => message(page, body).locator('.chat-tick');
const banner = (page: Page) => page.getByTestId('network-banner');

/** Types a message and presses Enter; the box empties once the Page took it. */
async function send(page: Page, body: string) {
  await composer(page).fill(body);
  await composer(page).press('Enter');
  await expect(composer(page)).toHaveValue('');
}

const storedBodies = (s: Stack, pattern: RegExp) => s.fake.stored(1).map((m) => m.body).filter((b) => pattern.test(b));

async function goOffline(s: Stack, platform: Platform, page: Page) {
  s.fake.offline('bob');
  await expect(statusOf(platform, page)).not.toHaveAttribute('data-state', 'online', { timeout: 15_000 });
}

for (const platform of ['desktop', 'web'] as const) {
  test.describe(`v1 send status UI on the ${platform}`, () => {
    test('offline send → 🕒 and no banner on the composer → online → ✓', async () => {
      test.setTimeout(90_000);
      const s = await stack();
      try {
        const bob = await s.open(platform);
        // Offline is the status badge and the 🕒 on each unsent bubble; the composer has no banner.
        await goOffline(s, platform, bob.page);
        await expect(banner(bob.page)).toHaveCount(0);
        for (const body of ['ui one', 'ui two', 'ui three']) await send(bob.page, body);
        for (const body of ['ui one', 'ui two', 'ui three']) await expect(tick(bob.page, body)).toHaveText('Sending…');
        await expect(banner(bob.page)).toHaveCount(0);
        // Nothing turns failed while offline.
        await wait(1_500);
        await expect(bob.page.locator('[data-state="failed"]')).toHaveCount(0);
        s.fake.online('bob');
        await expect(banner(bob.page)).toHaveCount(0, { timeout: 30_000 });
        for (const body of ['ui one', 'ui two', 'ui three']) await expect(message(bob.page, body)).toHaveAttribute('data-state', 'sent', { timeout: 30_000 });
        await expect(tick(bob.page, 'ui three')).not.toHaveText('Sending…');
        expect(storedBodies(s, /^ui /)).toEqual(['ui one', 'ui two', 'ui three']);
      } finally {
        await s.dispose();
      }
    });

    test('51st pending → Sending too fast, text kept', async () => {
      test.setTimeout(180_000);
      const s = await stack();
      try {
        const bob = await s.open(platform);
        await goOffline(s, platform, bob.page);
        for (let n = 1; n <= 50; n++) await send(bob.page, `pending ${n}`);
        // Let the engine's count of this chat's unsent rows reach the Page.
        await wait(1_000);
        await composer(bob.page).fill('one too many');
        await composer(bob.page).press('Enter');
        const toast = bob.page.getByTestId('chat-toast');
        await expect(toast).toContainText('Slow down');
        await expect(toast).toContainText('50 messages are still sending');
        await expect(composer(bob.page)).toHaveValue('one too many');
        await expect(message(bob.page, 'one too many')).toHaveCount(0);
        // The toast goes by itself after 4 s.
        await expect(toast).toHaveCount(0, { timeout: 10_000 });
        s.fake.online('bob');
        await expect(message(bob.page, 'pending 50')).toHaveAttribute('data-state', 'sent', { timeout: 60_000 });
      } finally {
        await s.dispose();
      }
    });

    test('CS rate limit 2/s → 🕒 then all sent in order', async () => {
      test.setTimeout(120_000);
      const s = await stack({ sendRate: { perSec: 2, burst: 2 } });
      try {
        const bob = await s.open(platform);
        const all = Array.from({ length: 8 }, (_, i) => `limited ${i + 1}`);
        for (const body of all) await send(bob.page, body);
        // While the limiter holds the later ones they stay 🕒, never failed.
        await expect(tick(bob.page, 'limited 8')).toHaveText('Sending…');
        await expect(message(bob.page, 'limited 8')).toHaveAttribute('data-state', 'sent', { timeout: 60_000 });
        expect(s.fake.rateLimited).toBeGreaterThan(0);
        expect(storedBodies(s, /^limited \d+$/)).toEqual(all);
        await expect(bob.page.locator('[data-state="failed"]')).toHaveCount(0);
        // A limit shorter than 3 s shows no toast (R3).
        await expect(bob.page.getByTestId('chat-toast')).toHaveCount(0);
      } finally {
        await s.dispose();
      }
    });

    test('force 5 ACK timeouts (CS hook) → failed → tap → sent once', async () => {
      test.setTimeout(300_000);
      const s = await stack();
      try {
        const bob = await s.open(platform);
        s.fake.swallowAcks('bob');
        await send(bob.page, 'ack never');
        const failed = bob.page.getByRole('button', { name: 'Failed · tap to retry' });
        await expect(failed).toBeVisible({ timeout: 200_000 });
        await expect(message(bob.page, 'ack never')).toHaveAttribute('data-state', 'failed');
        s.fake.swallowAcks('bob', false);
        await failed.click();
        await expect(message(bob.page, 'ack never')).toHaveAttribute('data-state', 'sent', { timeout: 30_000 });
        // The same client_msg_id went every time (R1), so the server stored it once and the thread shows one bubble.
        expect(new Set(s.fake.sentItems.filter((i) => i.body === 'ack never').map((i) => i.client_msg_id)).size).toBe(1);
        expect(storedBodies(s, /^ack never$/)).toEqual(['ack never']);
        await expect(message(bob.page, 'ack never')).toHaveCount(1);
      } finally {
        await s.dispose();
      }
    });
  });
}
