import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import { signInWeb, webOptions } from '../helpers/web-accounts';

// Runs only under `scripts/test-live.sh ui`, which brings a real `chat auth`, chat server and database.
const server = process.env.DESKFLOW_WEB_E2E_SERVER;
const password = process.env.DESKFLOW_WEB_E2E_PASSWORD;

test.describe('browser conversation list and New chat against a real account service', () => {
  test.skip(!server || !password, 'needs the live runner (DESKFLOW_WEB_E2E_SERVER and DESKFLOW_WEB_E2E_PASSWORD)');

  test('alice finds a new person, starts a direct chat, sends into it while it is empty, and they receive it', async () => {
    test.setTimeout(120_000);
    // The live database outlives a run, so alice and bob already share a chat. A person made for this run makes the chat new.
    const peer = `peer-${crypto.randomUUID().slice(0, 8)}`;
    execFileSync(path.resolve('.run/live/chat'), ['user', 'add', peer, '--password-stdin'], { input: `${password}\n`, env: process.env, stdio: ['pipe', 'ignore', 'inherit'] });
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
        return page;
      };
      const alice = await open('alice');
      const them = await open(peer);

      // Nothing is selected on the first screen.
      await expect(alice.getByRole('heading', { name: 'Start a conversation' })).toBeVisible();

      await alice.getByRole('button', { name: 'New chat' }).click();
      const dialog = alice.getByRole('dialog', { name: 'New conversation' });
      await dialog.getByRole('searchbox', { name: 'Find people' }).fill(peer);
      await dialog.getByRole('button', { name: new RegExp(peer, 'i') }).click();
      await expect(dialog).toBeHidden();

      // The new chat is open and has no messages: the Worker has not heard of it yet.
      await expect(alice.getByRole('region', { name: 'Conversation' }).getByText('Direct message')).toBeVisible();
      await expect(alice.getByText('No messages yet. Say hello!')).toBeVisible();

      const body = `hello ${crypto.randomUUID().slice(0, 8)}`;
      const input = alice.getByLabel('Message', { exact: true });
      await input.fill(body);
      await input.press('Enter');
      await expect(alice.getByTestId('chat-message').filter({ hasText: body })).toHaveAttribute('data-state', 'sent', { timeout: 15_000 });

      // Their list learns the chat from the message; its row previews it and is named after alice (not "Conversation <id>"),
      // and opening it shows the text in a direct chat.
      const row = them.getByRole('button', { name: new RegExp(body) });
      await expect(row).toBeVisible({ timeout: 20_000 });
      await expect(row.locator('.chat-conv-title')).toHaveText('alice', { timeout: 10_000 });
      await row.click();
      await expect(them.getByRole('region', { name: 'Conversation' }).getByText('Direct message')).toBeVisible();
      await expect(them.getByTestId('chat-message').filter({ hasText: body })).toHaveCount(1);

      // A reload clears the selection. Searching finds the message among those the page holds, and the hit opens its chat.
      await them.reload();
      await expect(them.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 20_000 });
      await expect(them.getByRole('heading', { name: 'Start a conversation' })).toBeVisible();
      await them.getByRole('searchbox', { name: 'Search messages' }).fill(body);
      await them.getByRole('button', { name: /^#\d+ · alice/ }).click({ timeout: 15_000 });
      await expect(them.getByTestId('chat-message').filter({ hasText: body })).toHaveCount(1);
    } finally {
      await browser?.close();
      await bridge?.close();
    }
  });

  test('alice sees a person Offline, then Active now once they sign in', async () => {
    test.setTimeout(120_000);
    const peer = `peer-${crypto.randomUUID().slice(0, 8)}`;
    execFileSync(path.resolve('.run/live/chat'), ['user', 'add', peer, '--password-stdin'], { input: `${password}\n`, env: process.env, stdio: ['pipe', 'ignore', 'inherit'] });
    let bridge: Awaited<ReturnType<typeof startWebServer>> | undefined;
    let browser: Browser | undefined;
    try {
      bridge = await startWebServer(webOptions(server!, path.resolve('.run/web-chat/client')));
      browser = await chromium.launch();
      const alice = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
      await alice.goto(bridge.url);
      await signInWeb(alice, 'alice', password!);
      await expect(alice.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 20_000 });

      // Their browser is closed: the chat opens with the person Offline, in the list and in the header.
      await alice.getByRole('button', { name: 'New chat' }).click();
      const dialog = alice.getByRole('dialog', { name: 'New conversation' });
      await dialog.getByRole('searchbox', { name: 'Find people' }).fill(peer);
      await dialog.getByRole('button', { name: new RegExp(peer, 'i') }).click();
      const thread = alice.getByRole('region', { name: 'Conversation' });
      await expect(thread.getByText('Offline')).toBeVisible({ timeout: 15_000 });
      const row = alice.getByRole('button', { name: new RegExp(peer, 'i') });
      await expect(row.getByRole('img', { name: 'Offline' })).toBeVisible();

      // They sign in; the next poll (every 20 s) shows them as active.
      const them = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
      await them.goto(bridge.url);
      await signInWeb(them, peer, password!);
      await expect(them.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 20_000 });
      await expect(thread.getByText('Active now')).toBeVisible({ timeout: 35_000 });
      await expect(row.getByRole('img', { name: 'Online' })).toBeVisible();
    } finally {
      await browser?.close();
      await bridge?.close();
    }
  });
});
