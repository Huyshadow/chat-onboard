import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { createMediaClient } from '../../src/chat/adapters/media/media-api';
import { uploadFile } from '../../src/chat/adapters/media/uploader';
import { fakeServer } from '../helpers/fake-cs';
import { fakeZlM3 } from '../helpers/fake-zl-m3';
import { chatPid, launchApp } from './helpers';

// A real 240×160 gradient PNG, so <img> decodes it and the screenshot shows an actual photo bubble.
function gradientPng(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    for (let x = 0; x < width; x++) rows.set([40 + (x * 180) / width, 90 + (y * 120) / height, 200], row + 1 + x * 3);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
const PNG = gradientPng(240, 160);
const PDF = Buffer.from('%PDF-1.4\n% minutes of the planning meeting\n%%EOF\n');

async function share(client: ReturnType<typeof createMediaClient>, bytes: Buffer, name: string, mime: string) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const { mediaId } = await uploadFile({
    file: { size: bytes.length, sha256, mime, name },
    api: client,
    read: async (r) => {
      const part = bytes.subarray(r.start, r.end);
      return { bytes: part, sha256: createHash('sha256').update(part).digest('hex') };
    },
  });
  return { media_id: mediaId, name, size: bytes.length, mime, sha256 };
}

test.describe('M8 chat', () => {
  test('sign in to a local CS, see history, send, and survive a server restart', async () => {
    const history = new Map([[1, [{ seq: 1, body: 'chào bob' }]]]);
    const first = fakeServer('cs-1', history);
    const port = await first.listen();
    const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'df-e2e-chat-'));
    const { app, page } = await launchApp({ userDataDir });

    await page.getByLabel('Name').fill('bob');
    await page.getByLabel('Server').fill(`localhost:${port}`);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online');
    await expect(page.getByTestId('chat-status')).toContainText('cs-1');

    await page.getByRole('button', { name: /Conversation 1/ }).click();
    await expect(page.getByTestId('chat-message')).toHaveText([/chào bob/]);
    await page.getByLabel('Message', { exact: true }).fill('hi alice');
    await page.getByLabel('Message', { exact: true }).press('Enter');
    // Checked by text: the history's own last message is already 'sent', so the state alone proves nothing.
    await expect(page.getByTestId('chat-message').last()).toContainText('hi alice');
    await expect(page.getByTestId('chat-message').last()).toHaveAttribute('data-state', 'sent');

    await first.close();
    await expect(page.getByTestId('chat-status')).not.toHaveAttribute('data-state', 'online');
    history.get(1)!.push({ seq: 3, body: 'while you were away' });
    const second = fakeServer('cs-2', history);
    await second.listen(port);
    await expect(page.getByTestId('chat-status')).toContainText('cs-2', { timeout: 20_000 });
    await expect(page.getByTestId('chat-message').last()).toContainText('while you were away');

    await app.close();
    await second.close();
  });

  test('chat reads and sends skip main once the window has its port, and the port comes back after a chat crash', async () => {
    const history = new Map([[1, [{ seq: 1, body: 'chào bob' }]]]);
    const server = fakeServer('cs-1', history);
    const port = await server.listen();
    const { app, page } = await launchApp();
    await page.getByLabel('Name').fill('bob');
    await page.getByLabel('Server').fill(`localhost:${port}`);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online');
    await page.getByRole('button', { name: /Conversation 1/ }).click();
    await expect(page.getByTestId('chat-message')).toHaveText([/chào bob/]);

    // Main registers no handler for the reads and commands any more: whatever lands here went over a port.
    const message = page.getByLabel('Message', { exact: true });
    await message.fill('over the port');
    await message.press('Enter');
    await expect(page.getByTestId('chat-message').last()).toContainText('over the port', { timeout: 3_000 });
    await expect(page.getByTestId('chat-message').last()).toHaveAttribute('data-state', 'sent', { timeout: 3_000 });

    const pid = await chatPid(app);
    expect(pid).not.toBeNull();
    process.kill(pid!, 'SIGKILL');
    await expect(page.getByTestId('chat-status')).not.toHaveAttribute('data-state', 'online');
    await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 10_000 });
    await message.fill('after the restart');
    await message.press('Enter');
    await expect(page.getByTestId('chat-message').last()).toContainText('after the restart', { timeout: 3_000 });
    await expect(page.getByTestId('chat-message').last()).toHaveAttribute('data-state', 'sent', { timeout: 3_000 });

    await app.close();
    await server.close();
  });

  test('a crashed renderer reloads by itself', async () => {
    const { app } = await launchApp();
    // forcefullyCrashRenderer() *kills* the renderer (reason 'killed'), which recovery deliberately leaves alone.
    // Page.crash over the debugger protocol is a real renderer crash, the case recovery exists for.
    const result = await app.evaluate(async ({ BrowserWindow }) => {
      const wc = BrowserWindow.getAllWindows()[0]!.webContents;
      const gone = new Promise<string>((resolve) => wc.once('render-process-gone', (_event, details) => resolve(details.reason)));
      const reloaded = new Promise<boolean>((resolve) => {
        wc.once('did-finish-load', () => resolve(true));
        setTimeout(() => resolve(false), 10_000);
      });
      wc.debugger.attach('1.3');
      wc.debugger.sendCommand('Page.crash').catch(() => undefined);
      const reason = await gone;
      return { reason, reloaded: await reloaded, crashed: wc.isCrashed() };
    });
    expect(result).toEqual({ reason: 'crashed', reloaded: true, crashed: false });
    await app.close();
  });

  test('M8b: attach a photo, see it inline, read it back by range, and save it', async () => {
    const media = fakeZlM3();
    await new Promise<void>((r) => media.server.listen(0, '127.0.0.1', r));
    const mediaUrl = `http://127.0.0.1:${(media.server.address() as AddressInfo).port}`;

    // alice already shared a photo in conversation 1, uploaded through the same client code DeskFlow uses.
    const alice = createMediaClient({ base: mediaUrl, user: 'alice', device: 'phone' });
    const photo = await share(alice, PNG, 'from-alice.png', 'image/png');
    const minutes = await share(alice, PDF, 'planning-meeting-minutes-final-v3.pdf', 'application/pdf');
    const alicePhoto = photo.media_id;
    media.shared.add(photo.media_id);
    media.shared.add(minutes.media_id);
    const history = new Map([
      [
        1,
        [
          { seq: 1, body: '', attachment: photo },
          { seq: 2, body: 'and the minutes', attachment: minutes },
        ],
      ],
    ]);
    const cs = fakeServer('cs-1', history, { media: mediaUrl, record: media.record, onAttachment: (id) => media.shared.add(id) });
    const port = await cs.listen();

    const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'df-e2e-media-'));
    const picked = path.join(userDataDir, 'cat.png');
    const savedTo = path.join(userDataDir, 'saved.png');
    await writeFile(picked, PNG);
    const { app, page } = await launchApp({ userDataDir });
    await app.evaluate(
      ({ dialog }, paths) => {
        dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [paths.picked] })) as typeof dialog.showOpenDialog;
        dialog.showSaveDialog = (async () => ({ canceled: false, filePath: paths.savedTo })) as typeof dialog.showSaveDialog;
      },
      { picked, savedTo },
    );

    await page.getByLabel('Name').fill('bob');
    await page.getByLabel('Server').fill(`localhost:${port}`);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online');
    await page.getByRole('button', { name: /Conversation 1/ }).click();

    const first = page.getByTestId('chat-message').first().getByRole('img', { name: 'from-alice.png' });
    await expect(first).toBeVisible();
    await expect.poll(() => first.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(240);
    await expect(page.getByTestId('chat-message').nth(1).getByTestId('chat-attachment')).toHaveAttribute('data-kind', 'file');
    await expect(page.getByTestId('chat-message').nth(1)).toContainText('PDF');

    // A seek is a Range request; main answers it from the cache with exactly those bytes.
    const ranged = await app.evaluate(async ({ net }, id) => {
      const res = await net.fetch(`media://m/${id}`, { headers: { Range: 'bytes=0-7' } });
      return { status: res.status, range: res.headers.get('content-range'), length: (await res.arrayBuffer()).byteLength };
    }, alicePhoto);
    expect(ranged).toEqual({ status: 206, range: `bytes 0-7/${PNG.length}`, length: 8 });

    await page.getByLabel('Message', { exact: true }).fill('my cat');
    await expect(page.getByText('Attach sends this text as the caption.')).toBeVisible();
    await page.getByRole('button', { name: 'Attach', exact: true }).click();
    const mine = page.getByTestId('chat-message').last();
    await expect(mine).toHaveAttribute('data-state', 'sent', { timeout: 15_000 });
    await expect(mine).toContainText('my cat');
    await expect(mine.getByRole('img', { name: 'cat.png' })).toBeVisible();
    expect(cs.received.find((f) => (f.payload as { attachment?: unknown }).attachment)?.payload).toMatchObject({ body: 'my cat', attachment: { name: 'cat.png' } });

    await page.screenshot({ path: test.info().outputPath('chat-media.png') });
    await page.getByTestId('chat-message').first().hover();
    await expect(page.getByTestId('chat-message').first().getByRole('button', { name: 'Save as…' })).toHaveCSS('opacity', '1');
    await page.screenshot({ path: test.info().outputPath('chat-media-hover.png') });
    await page.getByTestId('chat-message').first().getByRole('button', { name: 'Save as…' }).click();
    await expect.poll(() => readFile(savedTo).catch(() => null)).toEqual(PNG);

    await app.close();
    await cs.close();
    await new Promise((r) => media.server.close(r));
  });

  test('media:// still resolves through the DB right after a chat kill and once a replacement chat process is up', async () => {
    const media = fakeZlM3();
    await new Promise<void>((r) => media.server.listen(0, '127.0.0.1', r));
    const mediaUrl = `http://127.0.0.1:${(media.server.address() as AddressInfo).port}`;
    const alice = createMediaClient({ base: mediaUrl, user: 'alice', device: 'phone' });
    const photo = await share(alice, PNG, 'from-alice.png', 'image/png');
    media.shared.add(photo.media_id);
    const cs = fakeServer('cs-1', new Map([[1, [{ seq: 1, body: '', attachment: photo }]]]), { media: mediaUrl, record: media.record });
    const port = await cs.listen();
    const { app, page } = await launchApp();

    await page.getByLabel('Name').fill('bob');
    await page.getByLabel('Server').fill(`localhost:${port}`);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online');
    await page.getByRole('button', { name: /Conversation 1/ }).click();
    const img = page.getByTestId('chat-message').first().getByRole('img', { name: 'from-alice.png' });
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(240);

    const head = (id: string) =>
      app.evaluate(async ({ net }, mediaId) => {
        const res = await net.fetch(`media://m/${mediaId}`, { headers: { Range: 'bytes=0-7' } });
        return { status: res.status, range: res.headers.get('content-range') };
      }, id);
    const expected = { status: 206, range: `bytes 0-7/${PNG.length}` };

    const old = await chatPid(app);
    process.kill(old!, 'SIGKILL');
    expect(await head(photo.media_id)).toEqual(expected);
    await expect
      .poll(async () => {
        const now = await chatPid(app);
        return now !== null && now !== old;
      }, { timeout: 15_000 })
      .toBe(true);
    await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
    expect(await head(photo.media_id)).toEqual(expected);

    await app.close();
    await cs.close();
    await new Promise((r) => media.server.close(r));
  });
});
