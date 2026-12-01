import { mkdtemp, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, test, type Browser, type ElectronApplication, type Page } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import { fakeServer } from '../helpers/fake-cs';
import { fakeZlM3 } from '../helpers/fake-zl-m3';
import { noisePng } from '../helpers/noise-png';
import { signInWeb, webOptions } from '../helpers/web-accounts';
import { chatPid, launchApp, signInDesktop, stubPicker } from './helpers';

// v1/2 send (spec §6.1–6.3, F2b, F3, D3, R5, R8, R10, R11): SEND_BATCH → ACK_BATCH through a per-chat send queue
// (1 batch in flight, ≤ 12 messages), client_msg_id minted in the Page, crash recovery with ENGINE_READY. Every flow
// runs on the desktop (Electron chat process + SQLite) and on the web (the page's Worker + IndexedDB, behind the bridge).
//
// The chat server is the in-repo fake CS at protocol v6 with its HTTP API on. Test-only hooks stand in for the network:
// `offline`/`online` drop and refuse a user's connections, `swallowAcks` writes a batch but loses its ACK_BATCH, and
// `sendRate` is the CS's per-device send limit (messages per second, all or none).

type Platform = 'desktop' | 'web';

const assetsDir = path.resolve('.run/web-chat/client');
const PHOTO = noisePng(1024, 1030);
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Client {
  page: Page;
  app: ElectronApplication | null;
  close(): Promise<void>;
}

async function stack(opts: { sendRate?: { perSec: number; burst: number }; media?: boolean } = {}) {
  const media = opts.media ? fakeZlM3() : null;
  let mediaUrl: string | undefined;
  if (media) {
    await new Promise<void>((resolve) => media.server.listen(0, '127.0.0.1', resolve));
    mediaUrl = `http://127.0.0.1:${(media.server.address() as AddressInfo).port}`;
  }
  const fake = fakeServer('cs-v1-send', new Map([[1, [{ seq: 1, body: 'chào bob' }]]]), {
    http: true, fanout: true,
    ...(opts.sendRate && { sendRate: opts.sendRate }),
    ...(media && mediaUrl && { media: mediaUrl, record: media.record, onAttachment: (id: string) => media.shared.add(id) }),
  });
  const port = await fake.listen();
  let bridge: Awaited<ReturnType<typeof startWebServer>> | null = null;
  let browser: Browser | null = null;
  const apps: ElectronApplication[] = [];
  return {
    fake,
    media,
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
      if (media) await new Promise((resolve) => media.server.close(resolve));
    },
  };
}

const statusOf = (platform: Platform, page: Page) => page.getByTestId(platform === 'desktop' ? 'chat-status' : 'web-status');
const composer = (page: Page) => page.getByLabel('Message', { exact: true });
const messages = (page: Page) => page.getByTestId('chat-message');
const message = (page: Page, body: string) => messages(page).filter({ has: page.getByText(body, { exact: true }) });

/** Types a message and presses Enter; the box empties once the Page took it. */
async function send(page: Page, body: string) {
  await composer(page).fill(body);
  await composer(page).press('Enter');
  await expect(composer(page)).toHaveValue('');
}

/** The bodies shown, in order, that match `pattern` (the body element only). */
async function bodies(page: Page, pattern: RegExp): Promise<string[]> {
  return (await messages(page).locator('.chat-body').allTextContents()).filter((t) => pattern.test(t));
}

type Stack = Awaited<ReturnType<typeof stack>>;

/** The client_msg_id the server saw for a body (every SEND_BATCH item carrying it must agree). */
function idOf(s: Stack, body: string): string {
  const ids = new Set(s.fake.sentItems.filter((i) => i.body === body).map((i) => i.client_msg_id));
  expect([...ids], `one id for "${body}"`).toHaveLength(1);
  return [...ids][0]!;
}

/** The SEND_BATCH frames that carried any of these bodies, as lists of bodies. */
function batchesOf(s: Stack, wanted: string[]): string[][] {
  const byId = new Map(s.fake.sentItems.map((i) => [i.client_msg_id, i.body]));
  return s.fake.batches.map((ids) => ids.map((id) => byId.get(id)!)).filter((b) => b.some((body) => wanted.includes(body)));
}

const storedBodies = (s: Stack, pattern: RegExp) => s.fake.stored(1).map((m) => m.body).filter((b) => pattern.test(b));

async function goOffline(s: Stack, platform: Platform, page: Page) {
  s.fake.offline('bob');
  await expect(statusOf(platform, page)).not.toHaveAttribute('data-state', 'online', { timeout: 15_000 });
}

/** Kills the engine: the desktop's chat process (SIGKILL), or the web page's chat Worker (an uncaught error). */
async function killEngine(platform: Platform, client: Client) {
  if (platform === 'desktop') {
    const pid = await chatPid(client.app!);
    expect(pid).not.toBeNull();
    process.kill(pid!, 'SIGKILL');
    return;
  }
  const worker = client.page.workers().find((w) => w.url().includes('chat.worker'));
  expect(worker, 'the chat Worker').toBeDefined();
  await worker!.evaluate(() => { setTimeout(() => { throw new Error('e2e: the chat Worker dies'); }, 0); });
}

for (const platform of ['desktop', 'web'] as const) {
  test.describe(`v1 send on the ${platform}`, () => {
    test('send A, B, C → one SEND_BATCH, all sent in order', async () => {
      test.setTimeout(90_000);
      const s = await stack();
      try {
        const bob = await s.open(platform);
        // Typed while the socket is down, the three wait in the chat's queue and leave together on reconnect.
        await goOffline(s, platform, bob.page);
        const abc = ['send A', 'send B', 'send C'];
        for (const body of abc) await send(bob.page, body);
        await expect(message(bob.page, 'send C')).toHaveAttribute('data-state', 'pending');
        s.fake.online('bob');
        for (const body of abc) await expect(message(bob.page, body)).toHaveAttribute('data-state', 'sent', { timeout: 30_000 });
        expect(batchesOf(s, abc)).toEqual([abc]);
        const ids = abc.map((b) => Number(idOf(s, b)));
        expect([...ids].sort((a, b) => a - b)).toEqual(ids);
        expect(storedBodies(s, /^send [ABC]$/)).toEqual(abc);
        expect(await bodies(bob.page, /^send [ABC]$/)).toEqual(abc);
      } finally {
        await s.dispose();
      }
    });

    test('16 fast msgs → batches 12 + 4', async () => {
      test.setTimeout(120_000);
      const s = await stack();
      try {
        const bob = await s.open(platform);
        await goOffline(s, platform, bob.page);
        const all = Array.from({ length: 16 }, (_, i) => `fast ${i + 1}`);
        for (const body of all) await send(bob.page, body);
        s.fake.online('bob');
        await expect(message(bob.page, 'fast 16')).toHaveAttribute('data-state', 'sent', { timeout: 30_000 });
        for (const body of all) await expect(message(bob.page, body)).toHaveAttribute('data-state', 'sent');
        expect(batchesOf(s, all)).toEqual([all.slice(0, 12), all.slice(12)]);
        expect(storedBodies(s, /^fast \d+$/)).toEqual(all);
        expect(await bodies(bob.page, /^fast \d+$/)).toEqual(all);
      } finally {
        await s.dispose();
      }
    });

    test('offline send then reconnect → sent once, same ids', async () => {
      test.setTimeout(90_000);
      const s = await stack();
      try {
        const bob = await s.open(platform);
        // The first is written but its ACK_BATCH is lost with the socket; the second is typed while offline.
        s.fake.swallowAcks('bob');
        await send(bob.page, 'ack lost');
        await expect.poll(() => storedBodies(s, /^ack lost$/)).toEqual(['ack lost']);
        await goOffline(s, platform, bob.page);
        s.fake.swallowAcks('bob', false);
        await send(bob.page, 'typed offline');
        await expect(message(bob.page, 'typed offline')).toHaveAttribute('data-state', 'pending');
        s.fake.online('bob');
        for (const body of ['ack lost', 'typed offline']) await expect(message(bob.page, body)).toHaveAttribute('data-state', 'sent', { timeout: 30_000 });
        // The unacked one went again under the same id (the server answered dup); each is stored and shown once.
        expect(s.fake.sentItems.filter((i) => i.body === 'ack lost').length).toBeGreaterThanOrEqual(2);
        idOf(s, 'ack lost');
        idOf(s, 'typed offline');
        expect(storedBodies(s, /^(ack lost|typed offline)$/)).toEqual(['ack lost', 'typed offline']);
        await expect(message(bob.page, 'ack lost')).toHaveCount(1);
        await expect(message(bob.page, 'typed offline')).toHaveCount(1);
      } finally {
        await s.dispose();
      }
    });

    test('kill the engine mid-send → restart, resend only unsent, no duplicate bubble', async () => {
      test.setTimeout(120_000);
      const s = await stack();
      try {
        const bob = await s.open(platform);
        await send(bob.page, 'before the crash');
        await expect(message(bob.page, 'before the crash')).toHaveAttribute('data-state', 'sent', { timeout: 15_000 });
        // Mid-send: the server has written it, the ACK never comes, and the engine dies with the row unsent.
        s.fake.swallowAcks('bob');
        await send(bob.page, 'written, then the crash');
        await expect.poll(() => storedBodies(s, /^written, then the crash$/)).toHaveLength(1);
        await wait(300);
        await killEngine(platform, bob);
        s.fake.swallowAcks('bob', false);
        // The desktop window outlives its chat process: what is typed now is held in the Page until ENGINE_READY.
        if (platform === 'desktop') await send(bob.page, 'typed during the restart');
        await expect(statusOf(platform, bob.page)).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
        if (platform === 'web') {
          await bob.page.getByRole('button', { name: /^Conversation 1\b/ }).click();
          await send(bob.page, 'typed during the restart');
        }
        for (const body of ['before the crash', 'written, then the crash', 'typed during the restart']) {
          await expect(message(bob.page, body)).toHaveAttribute('data-state', 'sent', { timeout: 30_000 });
          await expect(message(bob.page, body)).toHaveCount(1);
        }
        // getDifference found the unacked row on the server and turned it sent: it was never sent again.
        expect(s.fake.sentItems.filter((i) => i.body === 'written, then the crash')).toHaveLength(1);
        expect(s.fake.sentItems.filter((i) => i.body === 'before the crash')).toHaveLength(1);
        expect(storedBodies(s, /^(before the crash|written, then the crash|typed during the restart)$/))
          .toEqual(['before the crash', 'written, then the crash', 'typed during the restart']);
        expect(Number(idOf(s, 'typed during the restart'))).toBeGreaterThan(Number(idOf(s, 'written, then the crash')));
      } finally {
        await s.dispose();
      }
    });

    test('rate limited (CS test config 2/s) → all arrive in order', async () => {
      test.setTimeout(120_000);
      const s = await stack({ sendRate: { perSec: 2, burst: 2 } });
      try {
        const bob = await s.open(platform);
        const all = Array.from({ length: 8 }, (_, i) => `limited ${i + 1}`);
        for (const body of all) await send(bob.page, body);
        await expect(message(bob.page, 'limited 8')).toHaveAttribute('data-state', 'sent', { timeout: 60_000 });
        for (const body of all) await expect(message(bob.page, body)).toHaveAttribute('data-state', 'sent');
        expect(s.fake.rateLimited).toBeGreaterThan(0);
        expect(storedBodies(s, /^limited \d+$/)).toEqual(all);
        expect(await bodies(bob.page, /^limited \d+$/)).toEqual(all);
        // RATE_LIMITED is a wait, never a failure: no row failed and every one is stored once.
        await expect(messages(bob.page).filter({ has: bob.page.locator('[data-state="failed"]') })).toHaveCount(0);
      } finally {
        await s.dispose();
      }
    });

    test('text after an uploading attachment arrives first', async () => {
      test.setTimeout(120_000);
      const s = await stack({ media: true });
      try {
        s.media!.faults.beforeChunk = () => wait(400);
        const bob = await s.open(platform);
        if (platform === 'desktop') {
          const dir = await mkdtemp(path.join(os.tmpdir(), 'df-v1-send-'));
          const picked = path.join(dir, 'photo.png');
          await writeFile(picked, PHOTO);
          await stubPicker(bob.app!, picked);
          await bob.page.getByRole('button', { name: 'Attach' }).click();
        } else {
          await bob.page.locator('input[type=file]').setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: PHOTO });
        }
        await expect(messages(bob.page).last().getByText(/Uploading…/)).toBeVisible({ timeout: 15_000 });
        await send(bob.page, 'text after the photo');
        // The text passes the upload: it is stored and shown sent while the photo is still uploading.
        await expect(message(bob.page, 'text after the photo')).toHaveAttribute('data-state', 'sent', { timeout: 15_000 });
        expect(s.fake.stored(1).some((m) => m.attachment)).toBe(false);
        await expect.poll(() => s.fake.stored(1).some((m) => m.attachment), { timeout: 60_000 }).toBe(true);
        const stored = s.fake.stored(1);
        const text = stored.find((m) => m.body === 'text after the photo')!;
        const photo = stored.find((m) => m.attachment)!;
        expect(text.seq).toBeLessThan(photo.seq);
      } finally {
        await s.dispose();
      }
    });

    test('51st pending → text stays in the input', async () => {
      test.setTimeout(180_000);
      const s = await stack();
      try {
        const bob = await s.open(platform);
        await goOffline(s, platform, bob.page);
        for (let n = 1; n <= 50; n++) await send(bob.page, `pending ${n}`);
        await expect(message(bob.page, 'pending 50')).toHaveAttribute('data-state', 'pending');
        // Let the engine's count of this chat's unsent rows reach the Page.
        await wait(1_000);
        await composer(bob.page).fill('one too many');
        await composer(bob.page).press('Enter');
        await expect(bob.page.getByText(/sending too fast/i)).toBeVisible();
        await expect(composer(bob.page)).toHaveValue('one too many');
        await expect(message(bob.page, 'one too many')).toHaveCount(0);
        expect(s.fake.sentItems.filter((i) => i.body === 'one too many')).toHaveLength(0);
        // Back online the 50 go out; then the same text is taken.
        s.fake.online('bob');
        await expect(message(bob.page, 'pending 50')).toHaveAttribute('data-state', 'sent', { timeout: 60_000 });
        await expect.poll(() => storedBodies(s, /^pending \d+$/).length, { timeout: 30_000 }).toBe(50);
        await wait(500);
        await composer(bob.page).press('Enter');
        await expect(composer(bob.page)).toHaveValue('');
        await expect(message(bob.page, 'one too many')).toHaveAttribute('data-state', 'sent', { timeout: 15_000 });
      } finally {
        await s.dispose();
      }
    });
  });
}
