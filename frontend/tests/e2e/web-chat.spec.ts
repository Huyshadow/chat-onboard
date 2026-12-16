import path from 'node:path';
import { chromium, expect, test, type Browser, type ElectronApplication } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import { fakeServer } from '../helpers/fake-cs';
import { launchApp, signInDesktop } from './helpers';
import { signInWeb, webOptions } from '../helpers/web-accounts';

// The browser runs the engine in the page's Worker.
test.describe.serial('browser ↔ Electron chat', () => {
  test('exchanges a ping and pong once and restores refresh', async ({ browserName: _browserName }, info) => {
    test.setTimeout(90_000);
    const actualServer = process.env.DESKFLOW_WEB_E2E_SERVER;
    const fixture = actualServer ? undefined : fakeServer('cs-web-test', new Map([[1, []]]), { http: true, fanout: true });
    let bridge: Awaited<ReturnType<typeof startWebServer>> | undefined;
    let browser: Browser | undefined;
    let app: ElectronApplication | undefined;
    try {
      const server = actualServer ?? `localhost:${await fixture!.listen()}`;
      // On the live stack the app signs in with the real account service too: a fake one's token is refused by the real chat server.
      const desktopServer = actualServer
        ? { live: { chatServer: server.replace(/^localhost/, '127.0.0.1'), authUrl: process.env.CHAT_AUTH_URL! } }
        : { chatPort: Number(server.split(':').pop()) };
      bridge = await startWebServer(webOptions(server, path.resolve('.run/web-chat/client'), fixture?.httpUrl));
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      await context.tracing.start({ screenshots: true, snapshots: true });
      const web = await context.newPage();
      const webErrors: string[] = [];
      web.on('pageerror', (error) => webErrors.push(error.message));
      await web.goto(bridge.url);
      await expect(web.getByRole('heading', { name: 'Sign in to chat' })).toBeVisible();
      await web.screenshot({ path: info.outputPath('browser-signin.png'), fullPage: true });
      await web.setViewportSize({ width: 390, height: 844 });
      await web.screenshot({ path: info.outputPath('browser-mobile.png'), fullPage: true });
      await expect.poll(() => web.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await web.setViewportSize({ width: 1280, height: 900 });
      await signInWeb(web, 'alice');
      await expect(web.getByTestId('web-status')).toHaveAttribute('data-state', 'online');
      await web.getByRole('button', { name: /^(Conversation 1|alice|bob)\b/i }).click();

      const desktop = await launchApp(desktopServer);
      app = desktop.app;
      let page = desktop.page;
      await signInDesktop(page, 'bob');
      await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online');
      await page.getByRole('button', { name: /^(Conversation 1|alice)\b/i }).click();

      const suffix = crypto.randomUUID().slice(0, 8);
      const ping = `ping from web ${suffix} · Xin chào 👋`;
      const pong = `pong from app ${suffix} · 你好`;
      const webPing = web.getByTestId('chat-message').filter({ hasText: ping });
      const desktopPing = page.getByTestId('chat-message').filter({ hasText: ping });
      await web.getByLabel('Message', { exact: true }).fill(ping);
      await web.getByLabel('Message', { exact: true }).press('Enter');
      await expect(webPing).toHaveAttribute('data-state', 'sent');
      await expect(desktopPing).toHaveCount(1);
      await expect(desktopPing).toContainText('alice');
      await page.getByLabel('Message', { exact: true }).fill(pong);
      await page.getByLabel('Message', { exact: true }).press('Enter');
      await expect(page.getByTestId('chat-message').filter({ hasText: pong })).toHaveAttribute('data-state', 'sent');
      const webPong = web.getByTestId('chat-message').filter({ hasText: pong });
      await expect(webPong).toHaveCount(1);
      await expect(webPong).toContainText('bob');
      await web.reload();
      // The HttpOnly cookie survives the reload: the page restores the session by itself and the stored history with it.
      await expect(web.getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0);
      await expect(web.getByTestId('web-status')).toHaveAttribute('data-state', 'online');
      await web.getByRole('button', { name: /^(Conversation 1|alice|bob)\b/i }).click();
      await expect(webPing).toHaveCount(1);
      await expect(webPong).toHaveCount(1);
      await web.setViewportSize({ width: 390, height: 844 });
      await expect.poll(() => web.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await expect(web.getByRole('button', { name: 'Send', exact: true })).toBeInViewport();
      await web.screenshot({ path: info.outputPath('browser-mobile-chat.png'), fullPage: true });
      await web.emulateMedia({ colorScheme: 'dark' });
      await web.screenshot({ path: info.outputPath('browser-dark-chat.png'), fullPage: true });
      await web.emulateMedia({ colorScheme: 'light' });
      await web.setViewportSize({ width: 1280, height: 900 });
      await web.screenshot({ path: info.outputPath('browser-pingpong.png'), fullPage: true });
      await page.screenshot({ path: info.outputPath('desktop-pingpong.png'), fullPage: true });
      await info.attach('Browser pingpong', { path: info.outputPath('browser-pingpong.png'), contentType: 'image/png' });
      await info.attach('Desktop pingpong', { path: info.outputPath('desktop-pingpong.png'), contentType: 'image/png' });
      expect(webErrors).toEqual([]);
      // Full Electron restart must restore accepted messages from encrypted SQLite,
      // rather than depending on the still-mounted React state or renderer cache.
      await app.close();
      app = undefined;
      const reopened = await launchApp({ userDataDir: desktop.userDataDir, ...desktopServer });
      app = reopened.app;
      page = reopened.page;
      await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online');
      await page.getByRole('button', { name: /^(Conversation 1|alice)\b/i }).click();
      await expect(page.getByTestId('chat-message').filter({ hasText: ping })).toHaveCount(1);
      await expect(page.getByTestId('chat-message').filter({ hasText: pong })).toHaveCount(1);
      await web.getByRole('button', { name: 'Sign out', exact: true }).click();
      await expect(web.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
      await context.tracing.stop({ path: info.outputPath('browser-trace.zip') });
      await info.attach('Browser trace', { path: info.outputPath('browser-trace.zip'), contentType: 'application/zip' });
    } finally {
      await browser?.close();
      await app?.close();
      await bridge?.close();
      await fixture?.close();
    }
  });
});
