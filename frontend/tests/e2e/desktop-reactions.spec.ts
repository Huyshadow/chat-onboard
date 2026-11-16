import path from 'node:path';
import { chromium, expect, test, type Browser, type ElectronApplication } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import { launchApp, signInDesktop } from './helpers';
import { signInWeb, webOptions } from '../helpers/web-accounts';

// Zalo PC: multi-react works the same on the desktop as in the browser. The fake chat server has no reacts, so this
// runs on the live stack only (scripts/test-live.sh ui).
test.describe.serial('multi-react on the desktop', () => {
  test('a desktop tap reaches the browser, and the desktop shows the browser\'s', async ({ browserName: _browserName }, info) => {
    const server = process.env.DESKFLOW_WEB_E2E_SERVER;
    const authUrl = process.env.CHAT_AUTH_URL;
    test.skip(!server || !authUrl, 'needs the live stack: the fake chat server has no reacts');
    test.setTimeout(90_000);
    let bridge: Awaited<ReturnType<typeof startWebServer>> | undefined;
    let browser: Browser | undefined;
    let app: ElectronApplication | undefined;
    try {
      bridge = await startWebServer(webOptions(server!, path.resolve('.run/web-chat/client')));
      browser = await chromium.launch({ headless: true });
      const web = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
      await web.goto(bridge.url);
      await signInWeb(web, 'alice');
      await expect(web.getByTestId('web-status')).toHaveAttribute('data-state', 'online');
      await web.getByRole('button', { name: /^(Conversation 1|alice|bob)\b/i }).click();
      const text = `react me ${crypto.randomUUID().slice(0, 8)}`;
      await web.getByLabel('Message', { exact: true }).fill(text);
      await web.getByLabel('Message', { exact: true }).press('Enter');
      const onWeb = web.getByTestId('chat-message').filter({ hasText: text });
      await expect(onWeb).toHaveAttribute('data-state', 'sent', { timeout: 15_000 });

      const desktop = await launchApp({ live: { chatServer: server!, authUrl: authUrl! } });
      app = desktop.app;
      const page = desktop.page;
      await signInDesktop(page, 'bob');
      await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online');
      await page.getByRole('button', { name: /^(Conversation 1|alice|bob)\b/i }).first().click();
      const onDesktop = page.getByTestId('chat-message').filter({ hasText: text });
      await expect(onDesktop).toHaveCount(1, { timeout: 15_000 });

      // Two taps of the heart: every tap counts.
      await onDesktop.locator('.chat-bubble').hover();
      await onDesktop.getByRole('button', { name: 'React to message' }).click();
      const heart = page.getByRole('menuitem', { name: 'Heart' });
      await heart.click();
      await heart.click();
      await expect(onDesktop.getByTestId('react-total')).toHaveText('2');
      await expect(onDesktop.getByTestId('message-reacts')).toHaveAttribute('data-status', 'confirmed', { timeout: 15_000 });
      await expect(onWeb.getByTestId('react-total')).toHaveText('2', { timeout: 15_000 });
      await page.screenshot({ path: info.outputPath('desktop-reacted.png') });

      // The browser's tap shows on the desktop.
      await onWeb.locator('.chat-bubble').hover();
      await onWeb.getByRole('button', { name: 'React to message' }).click();
      await web.getByRole('menuitem', { name: 'Heart' }).click();
      await expect(onDesktop.getByTestId('react-total')).toHaveText('3', { timeout: 15_000 });

      // After a reload the window has only what the database page carries: the counts are there.
      await page.reload();
      await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
      await page.getByRole('button', { name: /^(Conversation 1|alice|bob)\b/i }).first().click();
      await expect(onDesktop.getByTestId('react-total')).toHaveText('3');
    } finally {
      await browser?.close();
      await app?.close();
      await bridge?.close();
    }
  });
});
