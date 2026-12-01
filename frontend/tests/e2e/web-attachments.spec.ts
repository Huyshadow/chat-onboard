import { mkdtemp, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import { fakeServer } from '../helpers/fake-cs';
import { fakeZlM3 } from '../helpers/fake-zl-m3';
import { noisePng } from '../helpers/noise-png';
import { signInWeb, webOptions } from '../helpers/web-accounts';
import { launchApp, signInDesktop } from './helpers';

type FakeHistory = Parameters<typeof fakeServer>[1];

const assetsDir = path.resolve('.run/web-chat/client');
// Valid PNGs of noise: 1024×1030×3 raw bytes is just over 3 MiB, so the upload is seven 512 KiB chunks.
const THREE_MIB_PNG = noisePng(1024, 1030);
const SMALL_PNG = noisePng(48, 32, 7);
const CHUNK_COUNT = Math.ceil(THREE_MIB_PNG.length / (512 * 1024));

/** A fake chat server and media service, the bridge in front of both, and one Chromium context to browse it with. */
async function harness(node: string) {
  const history: FakeHistory = new Map([[1, []]]);
  const media = fakeZlM3();
  await new Promise<void>((resolve) => media.server.listen(0, '127.0.0.1', resolve));
  const mediaUrl = `http://127.0.0.1:${(media.server.address() as AddressInfo).port}`;
  const fixture = fakeServer(node, history, { http: true, fanout: true, media: mediaUrl, record: media.record, onAttachment: (id) => media.shared.add(id) });
  const port = await fixture.listen();
  const server = `127.0.0.1:${port}`;
  // The fake's HTTP API answers /difference and /history and passes media on to the media service.
  const bridge = await startWebServer(webOptions(server, assetsDir, fixture.httpUrl));
  const browser: Browser = await chromium.launch({ headless: true });
  const context: BrowserContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  return {
    history, media, fixture, port, server, bridge, context,
    /** Sends that carried an attachment, as the chat server received them. */
    attachmentSends: () => fixture.received.filter((r) => r.payload.attachment !== undefined),
    async dispose() {
      await browser.close();
      await bridge.close();
      await fixture.close();
      await new Promise((resolve) => media.server.close(resolve));
    },
  };
}

const messages = (page: Page) => page.getByTestId('chat-message');
const online = (page: Page) => expect(page.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
const open = (page: Page) => page.getByRole('button', { name: /^Conversation 1\b/ }).click();
const attach = (page: Page, name: string, buffer: Buffer, mimeType = 'image/png') => page.locator('input[type=file]').setInputFiles({ name, mimeType, buffer });
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function signedIn(h: Awaited<ReturnType<typeof harness>>, name = 'alice') {
  const page = await h.context.newPage();
  await page.goto(h.bridge.url);
  await signInWeb(page, name);
  await online(page);
  await open(page);
  return page;
}

test.describe('browser attachments', () => {
  test('attach a photo: progress, then inline after send', async () => {
    test.setTimeout(90_000);
    const h = await harness('cs-attach-photo');
    try {
      // Slow enough that the progress row is on screen for a while.
      h.media.faults.beforeChunk = () => wait(250);
      const page = await signedIn(h);
      await attach(page, 'big.png', THREE_MIB_PNG);

      const row = messages(page).last();
      await expect(row.getByText(/Uploading…/)).toBeVisible();
      await expect(row).toHaveAttribute('data-state', 'sent', { timeout: 30_000 });
      const img = row.getByRole('img', { name: 'big.png' });
      await expect(img).toHaveAttribute('src', /^\/api\/media\/[0-9a-f-]{36}$/);
      await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1024);
      await expect(row.getByText(/Uploading…/)).toHaveCount(0);

      expect(h.attachmentSends()).toHaveLength(1);
      // The SEND names the file; the chat server fills size and mime from the media service's own record.
      expect(h.attachmentSends()[0]!.payload).toMatchObject({ attachment: { name: 'big.png' } });
      expect(h.history.get(1)![0]!.attachment).toMatchObject({ name: 'big.png', size: THREE_MIB_PNG.length, mime: 'image/png' });
    } finally {
      await h.dispose();
    }
  });

  test('reload mid-upload and it finishes', async () => {
    test.setTimeout(90_000);
    const h = await harness('cs-attach-reload');
    try {
      h.media.faults.beforeChunk = () => wait(400);
      const page = await signedIn(h);
      await attach(page, 'big.png', THREE_MIB_PNG);
      await expect(messages(page).last().getByText(/Uploading…/)).toBeVisible();
      await expect.poll(() => h.media.stored.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
      expect(h.media.stored.length).toBeLessThan(CHUNK_COUNT);

      await page.reload();
      await open(page);
      await expect(messages(page)).toHaveCount(1);
      await expect(messages(page).last()).toHaveAttribute('data-state', 'sent', { timeout: 60_000 });
      await expect(messages(page).last().getByRole('img', { name: 'big.png' })).toBeVisible();

      // Resumed, not restarted: every chunk index was stored exactly once.
      expect(h.media.stored.map((s) => s.index).sort((a, b) => a - b)).toEqual(Array.from({ length: CHUNK_COUNT }, (_, i) => i));
      expect(new Set(h.media.stored.map((s) => s.mediaId)).size).toBe(1);
      expect(h.attachmentSends()).toHaveLength(1);
    } finally {
      await h.dispose();
    }
  });

  test('use here mid-upload finishes in the new tab', async () => {
    test.setTimeout(90_000);
    const h = await harness('cs-attach-use-here');
    try {
      h.media.faults.beforeChunk = () => wait(400);
      const a = await signedIn(h);
      const b = await h.context.newPage();
      await b.goto(h.bridge.url);
      await expect(b.getByRole('button', { name: 'Use here' })).toBeVisible();

      await attach(a, 'big.png', THREE_MIB_PNG);
      await expect(messages(a).last().getByText(/Uploading…/)).toBeVisible();
      await expect.poll(() => h.media.stored.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
      expect(h.media.stored.length).toBeLessThan(CHUNK_COUNT);

      await b.getByRole('button', { name: 'Use here' }).click();
      await expect(a.getByRole('heading', { name: 'Chat moved to another tab' })).toBeVisible();
      await open(b);
      await expect(messages(b)).toHaveCount(1);
      await expect(messages(b).last()).toHaveAttribute('data-state', 'sent', { timeout: 60_000 });
      await expect(messages(b).last().getByRole('img', { name: 'big.png' })).toBeVisible();

      expect(h.attachmentSends().map((r) => r.payload.client_msg_id)).toHaveLength(1);
      expect(h.history.get(1)).toHaveLength(1);
      expect(h.media.stored.map((s) => s.index).sort((x, y) => x - y)).toEqual(Array.from({ length: CHUNK_COUNT }, (_, i) => i));
    } finally {
      await h.dispose();
    }
  });

  test('the desktop sees the browser\'s photo, and the browser sees the desktop\'s', async () => {
    test.setTimeout(120_000);
    const h = await harness('cs-attach-desktop');
    const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'df-e2e-web-attach-'));
    const picked = path.join(userDataDir, 'desk.png');
    await writeFile(picked, SMALL_PNG);
    const desktop = await launchApp({ userDataDir, chatPort: h.port });
    try {
      await desktop.app.evaluate(({ dialog }, file) => {
        dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as typeof dialog.showOpenDialog;
      }, picked);
      await signInDesktop(desktop.page, 'bob');
      await expect(desktop.page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online');
      await desktop.page.getByRole('button', { name: /Conversation 1/ }).click();
      const web = await signedIn(h, 'alice');

      // Browser to desktop.
      await attach(web, 'from-web.png', SMALL_PNG);
      await expect(messages(web).last()).toHaveAttribute('data-state', 'sent', { timeout: 30_000 });
      const arrived = desktop.page.getByTestId('chat-message').getByRole('img', { name: 'from-web.png' });
      await expect(arrived).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => arrived.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(48);

      // Desktop to browser.
      await desktop.page.getByRole('button', { name: 'Attach', exact: true }).click();
      const back = web.getByTestId('chat-message').getByRole('img', { name: 'desk.png' });
      await expect(back).toBeVisible({ timeout: 15_000 });
      await expect(back).toHaveAttribute('src', /^\/api\/media\/[0-9a-f-]{36}$/);
      await expect.poll(() => back.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(48);
      expect(h.attachmentSends()).toHaveLength(2);
    } finally {
      await desktop.app.close();
      await h.dispose();
    }
  });
});
