import path from 'node:path';
import { chromium, expect, test, type Browser, type ElectronApplication } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import { fakeServer } from '../helpers/fake-cs';
import { launchApp, signInDesktop } from './helpers';
import { signInWeb, webOptions } from '../helpers/web-accounts';

test('web: a long word in the composer wraps inside the field instead of widening it', async () => {
  const fixture = fakeServer('layout-long-word-test', new Map([[1, [{ seq: 1, sender: 'bob', body: 'hi' }]]]), { http: true });
  let bridge: Awaited<ReturnType<typeof startWebServer>> | undefined;
  let browser: Browser | undefined;
  try {
    const server = `localhost:${await fixture.listen()}`;
    bridge = await startWebServer(webOptions(server, path.resolve('.run/web-chat/client'), fixture.httpUrl));
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 801 } });
    await page.goto(bridge.url);
    await signInWeb(page, 'alice');
    await page.getByRole('button', { name: /^Conversation 1\b/ }).click();
    const field = page.getByLabel('Message', { exact: true });
    await field.fill('haha'.repeat(80));
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 801 });
      const [fieldBox, formBox] = await Promise.all([field.boundingBox(), page.locator('.chat-composer').boundingBox()]);
      expect(fieldBox!.x + fieldBox!.width).toBeLessThanOrEqual(formBox!.x + formBox!.width + 0.5);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeInViewport();
    }
  } finally {
    await browser?.close();
    await bridge?.close();
    await fixture.close();
  }
});

test('web: long sent history scrolls inside the thread without scrolling the document', async () => {
  const fixture = fakeServer('layout-overflow-test', new Map([[1, Array.from({ length: 60 }, (_, i) => ({
    seq: i + 1, sender: 'alice', body: `Sent message ${i + 1}`,
  }))]]), { http: true });
  let bridge: Awaited<ReturnType<typeof startWebServer>> | undefined;
  let browser: Browser | undefined;
  try {
    const server = `localhost:${await fixture.listen()}`;
    bridge = await startWebServer(webOptions(server, path.resolve('.run/web-chat/client'), fixture.httpUrl));
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 801 } });
    await page.goto(bridge.url);
    await signInWeb(page, 'alice');
    await page.getByRole('button', { name: /^Conversation 1\b/ }).click();
    // v1 (G7): a new device takes the too_far snapshot and loads the newest 50; enough to overflow the thread.
    await expect(page.locator('.chat-message')).toHaveCount(50);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 801 });
      expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(801);
      const messages = page.locator('.chat-messages');
      expect(await messages.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
      await messages.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await expect(page.getByRole('log', { name: 'Messages' }).getByText('Sent message 60', { exact: true })).toBeInViewport();
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeInViewport();
      expect(await page.evaluate(() => scrollY)).toBe(0);
    }
  } finally {
    await browser?.close();
    await bridge?.close();
    await fixture.close();
  }
});

for (const platform of ['web', 'desktop'] as const) {
  test(`${platform}: conversations stay beside the thread and the composer stays reachable`, async ({ browserName: _browserName }, info) => {
    test.setTimeout(60_000);
    const fixture = fakeServer('layout-test', new Map(Array.from({ length: 20 }, (_, i) => [i + 1, i === 0 ? [{ seq: 1, sender: 'bob', body: 'Hey! How is the chat app coming along?' }, { seq: 2, sender: 'alice', body: 'Much better. Trying out the new layout now.' }, { seq: 3, sender: 'bob', body: 'Nice! Send me a message when you are ready 👋' }] : []])), { http: true, fanout: true });
    let bridge: Awaited<ReturnType<typeof startWebServer>> | undefined;
    let browser: Browser | undefined;
    let app: ElectronApplication | undefined;
    try {
      const port = await fixture.listen();
      const server = `localhost:${port}`;
      let page;
      if (platform === 'web') {
        bridge = await startWebServer(webOptions(server, path.resolve('.run/web-chat/client'), fixture.httpUrl));
        browser = await chromium.launch();
        page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
        await page.goto(bridge.url);
      } else {
        const desktop = await launchApp({ chatPort: port });
        app = desktop.app;
        page = desktop.page;
      }
      if (platform === 'web') {
        await signInWeb(page, 'alice');
      } else {
        await signInDesktop(page, 'alice');
      }
      await page.getByRole('button', { name: /^Conversation 1\b/ }).click();
      const nav = await page.getByRole('navigation', { name: 'Conversations' }).boundingBox();
      const thread = await page.locator('.chat-conv').boundingBox();
      expect(nav).not.toBeNull();
      expect(thread).not.toBeNull();
      expect(nav!.x + nav!.width).toBeLessThanOrEqual(thread!.x + 1);
      await page.getByLabel('Message', { exact: true }).fill('A message with a long unbroken word: ' + 'hello'.repeat(80));
      await page.getByLabel('Message', { exact: true }).press('Enter');
      await expect(page.locator('.chat-message')).toHaveCount(4);
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeInViewport();
      // The shell fills the window exactly: no line-box gap under it that would let the whole app scroll up.
      expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(await page.evaluate(() => innerHeight));
      await page.screenshot({ path: info.outputPath(`${platform}-wide.png`) });
      if (platform === 'web') await page.setViewportSize({ width: 390, height: 844 });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeInViewport();
      await page.screenshot({ path: info.outputPath(`${platform}-compact.png`) });
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.screenshot({ path: info.outputPath(`${platform}-dark.png`) });
    } finally {
      await browser?.close();
      await app?.close();
      await bridge?.close();
      await fixture.close();
    }
  });
}
