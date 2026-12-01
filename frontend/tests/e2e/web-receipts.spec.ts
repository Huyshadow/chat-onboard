import path from 'node:path';
import { chromium, expect, test, type Browser, type ElectronApplication } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import { fakeServer } from '../helpers/fake-cs';
import { launchApp, signInDesktop } from './helpers';
import { signInWeb, webOptions } from '../helpers/web-accounts';

// Zalo PC: my last message says Sent, then Delivered once the other's device has it, then Seen once they open the chat.
test.describe.serial('receipts between two users', () => {
  test('Delivered while the chat is closed, Seen once it is opened, and Seen again after a reload', async ({ browserName: _browserName }, info) => {
    test.setTimeout(90_000);
    const actualServer = process.env.DESKFLOW_WEB_E2E_SERVER;
    const fixture = actualServer ? undefined : fakeServer('cs-web-receipts', new Map([[1, []]]), { http: true, fanout: true });
    let bridge: Awaited<ReturnType<typeof startWebServer>> | undefined;
    let browser: Browser | undefined;
    let app: ElectronApplication | undefined;
    try {
      const server = actualServer ?? `localhost:${await fixture!.listen()}`;
      bridge = await startWebServer(webOptions(server, path.resolve('.run/web-chat/client'), fixture?.httpUrl));
      browser = await chromium.launch({ headless: true });
      const web = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
      await web.goto(bridge.url);
      await signInWeb(web, 'alice');
      await expect(web.getByTestId('web-status')).toHaveAttribute('data-state', 'online');
      // The shots show the newest messages, and the like button hanging below the last one.
      const toBottom = () => web.getByRole('log', { name: 'Messages' }).evaluate((list) => list.scrollTo({ top: list.scrollHeight }));
      const openWebChat = () => web.getByRole('button', { name: /^(Conversation 1|alice|bob)\b/i }).click();
      await openWebChat();

      // Bob is not signed in anywhere yet: the server has it, his device does not.
      const early = `receipt early ${crypto.randomUUID().slice(0, 8)}`;
      const webEarly = web.getByTestId('chat-message').filter({ hasText: early });
      await web.getByLabel('Message', { exact: true }).fill(early);
      await web.getByLabel('Message', { exact: true }).press('Enter');
      await expect(webEarly.locator('.chat-tick')).toHaveAttribute('data-receipt', 'Sent', { timeout: 15_000 });
      await toBottom();
      await web.screenshot({ path: info.outputPath('web-sent.png') });

      // On a real stack the desktop signs in at the real account service: a fake one's token is refused at HELLO.
      const authUrl = process.env.CHAT_AUTH_URL;
      const desktop = await launchApp(actualServer && authUrl ? { live: { chatServer: server, authUrl } } : { chatPort: Number(server.split(':').pop()) });
      app = desktop.app;
      const page = desktop.page;
      await signInDesktop(page, 'bob');
      await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online');
      // His catch-up brings it to his device: the DELIVERED that follows reaches Alice.
      await expect(webEarly.locator('.chat-tick')).toHaveAttribute('data-receipt', 'Delivered', { timeout: 15_000 });

      const ping = `receipt ping ${crypto.randomUUID().slice(0, 8)}`;
      const webPing = web.getByTestId('chat-message').filter({ hasText: ping });
      await web.getByLabel('Message', { exact: true }).fill(ping);
      await web.getByLabel('Message', { exact: true }).press('Enter');
      await expect(webPing).toHaveAttribute('data-state', 'sent');
      await expect(webPing.locator('[data-receipt]')).toHaveAttribute('data-receipt', 'Delivered', { timeout: 15_000 });
      await toBottom();
      await web.screenshot({ path: info.outputPath('web-delivered.png') });

      await page.getByRole('button', { name: /^(Conversation 1|alice|bob)\b/i }).first().click();
      await expect(page.getByTestId('chat-message').filter({ hasText: ping })).toHaveCount(1);
      await expect(webPing.locator('[data-receipt]')).toHaveAttribute('data-receipt', 'Seen', { timeout: 15_000 });
      await toBottom();
      await web.screenshot({ path: info.outputPath('web-seen.png') });
      // Zalo PC: the like button shows on the bubble's corner only while the message is hovered.
      const like = webPing.locator('.chat-frame-picker');
      await expect(like).toHaveCSS('opacity', '0');
      await webPing.locator('.chat-bubble').hover();
      await expect(like).toHaveCSS('opacity', '1');
      await web.screenshot({ path: info.outputPath('web-react-hover.png') });

      await web.reload();
      await expect(web.getByTestId('web-status')).toHaveAttribute('data-state', 'online');
      await openWebChat();
      await expect(webPing.locator('[data-receipt]')).toHaveAttribute('data-receipt', 'Seen', { timeout: 15_000 });
      await web.screenshot({ path: info.outputPath('web-seen-after-reload.png') });

      // With the connection gone, a new message stays in Sending, and the last sent one no longer ends the chat.
      await bridge.close();
      bridge = undefined;
      const queued = web.getByTestId('chat-message').filter({ hasText: `queued ${ping}` });
      await web.getByLabel('Message', { exact: true }).fill(`queued ${ping}`);
      await web.getByLabel('Message', { exact: true }).press('Enter');
      await expect(queued).toHaveAttribute('data-state', 'pending');
      await expect(queued.locator('.chat-tick')).toHaveAttribute('data-tick', 'Sending');
      await toBottom();
      await web.screenshot({ path: info.outputPath('web-sending.png') });
    } finally {
      await browser?.close();
      await app?.close();
      await bridge?.close();
      await fixture?.close();
    }
  });
});
