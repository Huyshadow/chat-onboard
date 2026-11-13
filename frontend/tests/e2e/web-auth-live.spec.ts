import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import { signInWeb, webOptions } from '../helpers/web-accounts';

// Runs only under `scripts/test-live.sh ui`, which brings a real `chat auth`, chat server and database.
const server = process.env.DESKFLOW_WEB_E2E_SERVER;
const password = process.env.DESKFLOW_WEB_E2E_PASSWORD;

test.describe('browser login against a real database', () => {
  test.skip(!server || !password, 'needs the live runner (DESKFLOW_WEB_E2E_SERVER and DESKFLOW_WEB_E2E_PASSWORD)');

  test('two accounts sign in, chat, persist, reload and sign out', async () => {
    test.setTimeout(120_000);
    let bridge: Awaited<ReturnType<typeof startWebServer>> | undefined;
    let browser: Browser | undefined;
    try {
      bridge = await startWebServer(webOptions(server!, path.resolve('.run/web-chat/client')));
      browser = await chromium.launch();
      const open = async (name: string): Promise<Page> => {
        const page = await (await browser!.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
        await page.goto(bridge!.url);
        await signInWeb(page, name, password!);
        await expect(page.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 20_000 });
        await page.getByRole('button', { name: /^(Conversation 1|alice|bob)\b/i }).click();
        return page;
      };
      const alice = await open('alice');
      const bob = await open('bob');

      const body = `e2e-${crypto.randomUUID().slice(0, 8)}`;
      const input = alice.getByLabel('Message', { exact: true });
      await input.fill(body);
      await input.press('Enter');
      await expect(bob.getByTestId('chat-message').filter({ hasText: body })).toHaveCount(1, { timeout: 15_000 });

      // The message is in the real database, written once, by the account that sent it.
      await expect.poll(() => execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'chat', '-d', 'chat_ui_test', '-tAc',
        `SELECT count(*) FROM messages WHERE sender_user='alice' AND body='${body}'`], { encoding: 'utf8' }).trim()).toBe('1');

      // A reload keeps the session (the HttpOnly cookie) and the history.
      await alice.reload();
      await expect(alice.getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0);
      await expect(alice.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 20_000 });
      await alice.getByRole('button', { name: /^(Conversation 1|alice|bob)\b/i }).click();
      await expect(alice.getByTestId('chat-message').filter({ hasText: body })).toHaveCount(1);

      // Signing out takes alice to the login form and leaves bob online.
      await alice.getByRole('button', { name: 'Sign out' }).click();
      await expect(alice.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
      await expect(bob.getByTestId('web-status')).toHaveAttribute('data-state', 'online');

      // A wrong password is refused with the exact copy.
      await signInWeb(alice, 'alice', `${password}-wrong`);
      await expect(alice.getByRole('alert')).toHaveText('Invalid account name or password');
    } finally {
      await browser?.close();
      await bridge?.close();
    }
  });
});
