import path from 'node:path';
import { chromium, expect, test, type Browser } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import type { AuthClient, TokenSet } from '../../src/chat/adapters/auth/auth-client';
import { fakeServer } from '../helpers/fake-cs';
import { fakeAccounts, signInWeb, webOptions } from '../helpers/web-accounts';

type FakeHistory = Parameters<typeof fakeServer>[1];

const PEOPLE: Record<string, string> = { alice: 'Alice', bob: 'Bob', carol: 'Carol', dave: 'Dave Nguyen' };

/**
 * The account service's directory routes as the bridge's `directoryFetch` sees them: who calls is read from the bearer
 * token the fake accounts issued. Direct chats only (that is all the spec needs); a direct chat's title is the other
 * person's display name, as the real list answers.
 */
function fakeDirectory() {
  const owners = new Map<string, string>();
  const conversations: { convId: number; members: string[] }[] = [];
  let nextConv = 1;
  const auth = (inner: AuthClient): AuthClient => {
    const note = (tokens: TokenSet) => {
      owners.set(tokens.accessToken, tokens.user.id);
      return tokens;
    };
    return { login: async (req) => note(await inner.login(req)), refresh: async (token) => note(await inner.refresh(token)), logout: (token) => inner.logout(token) };
  };
  const create = (caller: string, peer: string) => {
    const members = [caller, peer].sort();
    const existing = conversations.find((c) => c.members.join() === members.join());
    if (existing) return { conv_id: existing.convId, kind: 'direct', created: false };
    const convId = nextConv++;
    conversations.push({ convId, members });
    return { conv_id: convId, kind: 'direct', created: true };
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const caller = owners.get(new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '');
    if (!caller) return Response.json({ error: 'session_ended' }, { status: 401 });
    if (url.pathname === '/users/search') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase();
      const users = Object.entries(PEOPLE)
        .filter(([id, name]) => id !== caller && (id.includes(q) || name.toLowerCase().includes(q)))
        .map(([id, name]) => ({ id, display_name: name }));
      return Response.json({ users, total: users.length });
    }
    if (url.pathname === '/conversations' && init?.method === 'POST') {
      const req = JSON.parse(String(init.body)) as { kind: string; members: string[] };
      const peer = req.members[0]!;
      if (req.kind !== 'direct' || !(peer in PEOPLE)) return Response.json({ error: 'unknown_member' }, { status: 404 });
      return Response.json(create(caller, peer));
    }
    if (url.pathname === '/conversations') {
      const mine = conversations.filter((c) => c.members.includes(caller)).reverse();
      return Response.json({
        conversations: mine.map((c) => {
          const peer = c.members.find((m) => m !== caller)!;
          return { conv_id: c.convId, kind: 'direct', title: PEOPLE[peer], peer, member_count: 2 };
        }),
      });
    }
    if (url.pathname === '/presence') return Response.json({ online: [] });
    return Response.json({ error: 'not_found' }, { status: 404 });
  };
  return { auth, fetch, create };
}

test('New chat opens a direct chat, and a chat someone else starts joins the list and survives a reload', async ({ browserName: _browserName }) => {
  test.setTimeout(60_000);
  const history: FakeHistory = new Map();
  const fixture = fakeServer('cs-web-new-chat', history, { fanout: true });
  const directory = fakeDirectory();
  let bridge: Awaited<ReturnType<typeof startWebServer>> | undefined;
  let browser: Browser | undefined;
  try {
    const server = `127.0.0.1:${await fixture.listen()}`;
    const options = webOptions(server, path.resolve('.run/web-chat/client'));
    bridge = await startWebServer({ ...options, createAuth: () => directory.auth(fakeAccounts()), directoryFetch: directory.fetch });
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const web = await context.newPage();
    const webErrors: string[] = [];
    web.on('pageerror', (error) => webErrors.push(error.message));
    await web.goto(bridge.url);
    await signInWeb(web, 'carol');
    await expect(web.getByTestId('web-status')).toHaveAttribute('data-state', 'online');
    const rail = web.getByRole('navigation', { name: 'Conversations' });
    await expect(rail.getByText('No conversations yet.')).toBeVisible();

    const suffix = crypto.randomUUID().slice(0, 8);
    const hello = `hi Dave ${suffix}`;
    const fromAlice = `Alice says hi ${suffix}`;

    await test.step('New chat: search, pick, open and send', async () => {
      await rail.getByRole('button', { name: 'New chat' }).click();
      const dialog = web.getByRole('dialog', { name: 'New conversation' });
      await expect(dialog).toBeVisible();
      await dialog.getByRole('searchbox', { name: 'Find people' }).fill('dav');
      await dialog.getByRole('button', { name: /Dave Nguyen/ }).click();
      await expect(dialog).toHaveCount(0);
      const daveRow = rail.getByRole('button', { name: /Dave Nguyen/ });
      await expect(daveRow).toHaveAttribute('aria-current', 'true');
      await web.getByLabel('Message', { exact: true }).fill(hello);
      await web.getByLabel('Message', { exact: true }).press('Enter');
      await expect(web.getByTestId('web-message').filter({ hasText: hello })).toHaveAttribute('data-state', 'sent');
      await expect(daveRow).toContainText(hello);
    });

    await test.step('a chat another account starts shows up without a reload', async () => {
      const { conv_id: convId } = directory.create('alice', 'carol');
      history.set(convId, [{ seq: 1, body: fromAlice, sender: 'alice' }]);
      fixture.push(convId, 1, fromAlice);
      // The directory list is not reloaded until the page comes back online, so the row has no title yet: it is the number.
      const aliceRow = rail.getByRole('button', { name: new RegExp(`\\bConversation ${convId}\\b`) });
      await expect(aliceRow).toContainText(fromAlice);
      await aliceRow.click();
      await expect(aliceRow).toHaveAttribute('aria-current', 'true');
      await expect(web.getByTestId('web-message').filter({ hasText: fromAlice })).toHaveCount(1);
    });

    await test.step('both chats and their messages come back from the browser store after a reload', async () => {
      // With the chat server gone the page cannot go online, so no INBOX or SYNC refills it: what it shows is what the
      // v2 IndexedDB stores kept. The directory still names the rows; the previews and messages are local only.
      await fixture.close();
      await web.reload();
      await expect(web.getByTestId('web-status')).not.toHaveAttribute('data-state', 'online');
      const daveRow = rail.getByRole('button', { name: /Dave Nguyen/ });
      const aliceRow = rail.getByRole('button', { name: /^Alice\b/ });
      await expect(daveRow).toContainText(hello);
      await expect(aliceRow).toContainText(fromAlice);
      await aliceRow.click();
      await expect(web.getByTestId('web-message').filter({ hasText: fromAlice })).toHaveCount(1);
      await daveRow.click();
      await expect(web.getByTestId('web-message').filter({ hasText: hello })).toHaveAttribute('data-state', 'sent');
    });

    expect(webErrors).toEqual([]);
  } finally {
    await browser?.close();
    await bridge?.close();
    await fixture.close();
  }
});
