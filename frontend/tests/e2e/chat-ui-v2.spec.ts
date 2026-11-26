import path from 'node:path';
import { chromium, expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import { fakeServer } from '../helpers/fake-cs';
import { signInWeb, webOptions } from '../helpers/web-accounts';

type FakeHistory = Parameters<typeof fakeServer>[1];

const assetsDir = path.resolve('.run/web-chat/client');

// Two days of messages: yesterday at noon and a minute ago (never before today's midnight).
const startOfToday = new Date(new Date().setHours(0, 0, 0, 0)).getTime();
const yesterday = startOfToday - 12 * 3600_000;
const today = Math.max(Date.now() - 60_000, startOfToday + 1000);

/** Direct chats with bob (two days), carol and dave, and the Design team group. The directory names only the group, so the
 * direct rows read "Conversation N". */
function history(): FakeHistory {
  return new Map([
    [1, [
      { seq: 1, body: 'yesterday from bob', sender: 'bob', ts: yesterday },
      { seq: 2, body: 'today from bob', sender: 'bob', ts: today },
    ]],
    [2, [{ seq: 1, body: 'hi from carol', sender: 'carol', ts: today }]],
    [3, [{ seq: 1, body: 'welcome to the team', sender: 'carol', ts: today }]],
    [4, [{ seq: 1, body: 'hi from dave', sender: 'dave', ts: yesterday }]],
  ]);
}

const PEOPLE = [
  { id: 'bob', display_name: 'Bob' },
  { id: 'carol', display_name: 'Carol' },
  { id: 'dave', display_name: 'Dave' },
];

/** The account service's directory, as the bridge's `directoryFetch` seam answers it: titles, people and presence. */
const directoryFetch = (async (input: string | URL | Request) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  if (url.pathname === '/conversations') {
    return json({
      conversations: [
        { conv_id: 1, kind: 'direct', title: null, peer: 'bob', member_count: 2 },
        { conv_id: 2, kind: 'direct', title: null, peer: 'carol', member_count: 2 },
        { conv_id: 3, kind: 'group', title: 'Design team', peer: null, member_count: 3 },
        { conv_id: 4, kind: 'direct', title: null, peer: 'dave', member_count: 2 },
      ],
    });
  }
  if (url.pathname === '/users/search') {
    const q = (url.searchParams.get('q') ?? '').toLowerCase();
    const users = PEOPLE.filter((p) => p.id.includes(q) || p.display_name.toLowerCase().includes(q));
    return json({ users, total: users.length });
  }
  if (url.pathname === '/presence') return json({ online: ['bob'] });
  return new Response(JSON.stringify({ error: 'bad_request' }), { status: 400 });
}) as typeof fetch;

let browser: Browser;
let fixture: ReturnType<typeof fakeServer>;
let bridge: Awaited<ReturnType<typeof startWebServer>>;

test.beforeAll(async () => {
  fixture = fakeServer('cs-ui-v2', history(), { http: true, fanout: true });
  const port = await fixture.listen();
  bridge = await startWebServer({ ...webOptions(`127.0.0.1:${port}`, assetsDir, fixture.httpUrl), directoryFetch });
  browser = await chromium.launch({ headless: true });
});

test.afterAll(async () => {
  await browser?.close();
  await bridge?.close();
  await fixture?.close();
});

async function signedIn(width = 1280, height = 900): Promise<Page> {
  const page = await (await browser.newContext({ viewport: { width, height } })).newPage();
  await page.goto(bridge.url);
  await signInWeb(page, 'alice');
  await expect(page.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
  await expect(rows(page)).toHaveCount(4);
  return page;
}

const list = (page: Page) => page.getByRole('navigation', { name: 'Conversations' });
const rows = (page: Page) => list(page).locator('.chat-convs > li > button');
const row = (page: Page, name: RegExp) => list(page).getByRole('button', { name });
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });
const thread = (page: Page) => page.getByRole('region', { name: 'Conversation', exact: true });
const noHorizontalScroll = (el: Locator) => el.evaluate((node) => node.scrollWidth <= node.clientWidth && document.documentElement.scrollWidth <= innerWidth);

/** The box that takes the click: walks out from the centre until `elementFromPoint` leaves the control (its ::after counts). */
async function hitBox(control: Locator): Promise<{ width: number; height: number }> {
  return control.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const inside = (x: number, y: number) => {
      const hit = document.elementFromPoint(x, y);
      return hit !== null && (hit === el || el.contains(hit));
    };
    const reach = (dx: number, dy: number) => {
      let n = 0;
      while (n < 80 && inside(cx + dx * (n + 1), cy + dy * (n + 1))) n++;
      return n;
    };
    return { width: reach(-1, 0) + reach(1, 0) + 1, height: reach(0, -1) + reach(0, 1) + 1 };
  });
}

test.describe('Chat UI v2 (browser)', () => {
  test('All / Unread / Groups filter the list, one tab selected at a time', async () => {
    const page = await signedIn();
    const tabs = page.getByRole('tab');
    await expect(tabs).toHaveCount(3);
    await expect(tab(page, 'All')).toHaveAttribute('aria-selected', 'true');

    await tab(page, 'Groups').click();
    await expect(tabs.and(page.locator('[aria-selected="true"]'))).toHaveCount(1);
    await expect(tab(page, 'Groups')).toHaveAttribute('aria-selected', 'true');
    await expect(rows(page)).toHaveCount(1);
    await expect(row(page, /^Design team\b/)).toBeVisible();

    // v1 (G6): the browser keeps read state like the desktop. Every chat here holds the others' unread messages.
    await tab(page, 'Unread').click();
    await expect(tab(page, 'Unread')).toHaveAttribute('aria-selected', 'true');
    await expect(tab(page, 'Groups')).toHaveAttribute('aria-selected', 'false');
    await expect(rows(page)).toHaveCount(4);
    await expect(list(page).getByText('No unread conversations')).toHaveCount(0);

    await tab(page, 'All').click();
    await expect(tabs.and(page.locator('[aria-selected="true"]'))).toHaveCount(1);
    await expect(rows(page)).toHaveCount(4);
    await page.context().close();
  });

  test('the thread shows a day separator per day', async () => {
    const page = await signedIn();
    await row(page, /^Conversation 1\b/).click();
    await expect(page.getByTestId('chat-message')).toHaveCount(2);
    const days = thread(page).getByRole('separator');
    await expect(days).toHaveCount(2);
    await expect(thread(page).getByRole('separator', { name: 'Yesterday' })).toBeVisible();
    await expect(thread(page).getByRole('separator', { name: 'Today' })).toBeVisible();
    await page.context().close();
  });

  test('Send is disabled while the field is empty and enabled after typing', async () => {
    const page = await signedIn();
    await row(page, /^Conversation 2\b/).click();
    const send = page.getByRole('button', { name: 'Send', exact: true });
    await expect(send).toBeDisabled();
    await page.getByLabel('Message', { exact: true }).fill('   ');
    await expect(send).toBeDisabled();
    await page.getByLabel('Message', { exact: true }).fill('hello');
    await expect(send).toBeEnabled();
    await page.context().close();
  });

  for (const width of [390, 320]) {
    test(`at ${width}px the list and the thread do not scroll sideways and Back returns to the list`, async () => {
      const page = await signedIn(width, 844);
      await expect(list(page)).toBeVisible();
      await expect(thread(page)).toHaveCount(0);
      expect(await noHorizontalScroll(list(page))).toBe(true);

      await row(page, /^Design team\b/).click();
      await expect(thread(page)).toBeVisible();
      await expect(list(page)).toBeHidden();
      await expect(page.getByTestId('chat-message')).toHaveCount(1);
      expect(await noHorizontalScroll(thread(page))).toBe(true);
      expect(await noHorizontalScroll(page.locator('.chat-messages'))).toBe(true);

      await page.getByRole('button', { name: 'Back to conversations' }).click();
      await expect(list(page)).toBeVisible();
      await expect(rows(page)).toHaveCount(4);
      expect(await noHorizontalScroll(list(page))).toBe(true);
      await page.context().close();
    });
  }

  test('Tab reaches the rail, the tabs, a row and the composer in that order', async () => {
    const page = await signedIn();
    await row(page, /^Conversation 1\b/).click();
    await expect(page.getByTestId('chat-message')).toHaveCount(2);
    // Start the Tab sequence from the top of the page, not from the row just clicked.
    await page.evaluate(() => {
      document.body.tabIndex = -1;
      document.body.focus();
      document.body.removeAttribute('tabindex');
    });

    const order: string[] = [];
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('Tab');
      const name = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || el === document.body) return 'body';
        const label = el.getAttribute('aria-label') ?? el.textContent?.trim() ?? '';
        return `${el.getAttribute('role') ?? el.tagName.toLowerCase()}:${label}`;
      });
      order.push(name);
      if (name === 'textarea:Message') break;
    }
    const at = (match: (s: string) => boolean) => order.findIndex(match);
    const account = at((s) => s.startsWith('button:Account:'));
    const signOut = at((s) => s === 'button:Sign out');
    const firstTab = at((s) => s === 'tab:All');
    const aRow = at((s) => /^button:\w?(Conversation \d|Design team)/.test(s));
    const composer = at((s) => s === 'textarea:Message');
    for (const i of [account, signOut, firstTab, aRow, composer]) expect(i, order.join(' → ')).toBeGreaterThanOrEqual(0);
    expect(account).toBeLessThan(signOut);
    expect(signOut).toBeLessThan(firstTab);
    expect(firstTab).toBeLessThan(aRow);
    expect(aRow).toBeLessThan(composer);
    await page.context().close();
  });

  test('New chat in group mode: two picks make two chips, Close and chip-remove take a 44px touch, and at 500px it fills the window', async () => {
    const page = await signedIn();
    await page.getByRole('button', { name: 'New chat' }).click();
    const dialog = page.getByRole('dialog', { name: 'New conversation' });
    await dialog.getByRole('radio', { name: 'Group' }).check();
    await dialog.getByRole('searchbox', { name: 'Find people' }).fill('car');
    await dialog.getByRole('checkbox', { name: /Carol/ }).check();
    await dialog.getByRole('searchbox', { name: 'Find people' }).fill('dav');
    await dialog.getByRole('checkbox', { name: /Dave/ }).check();
    const chips = dialog.getByRole('list', { name: 'People in the group' }).getByRole('listitem');
    await expect(chips).toHaveCount(2);

    for (const control of [dialog.getByRole('button', { name: 'Close' }), dialog.getByRole('button', { name: 'Remove Carol' }), dialog.getByRole('button', { name: 'Remove Dave' })]) {
      expect(await control.boundingBox()).not.toBeNull();
      const box = await hitBox(control);
      expect(box.width, await control.getAttribute('aria-label') ?? '').toBeGreaterThanOrEqual(44);
      expect(box.height, await control.getAttribute('aria-label') ?? '').toBeGreaterThanOrEqual(44);
    }

    await page.setViewportSize({ width: 500, height: 800 });
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeLessThanOrEqual(0.5);
    expect(box!.y).toBeLessThanOrEqual(0.5);
    expect(box!.width).toBeGreaterThanOrEqual(499.5);
    expect(box!.height).toBeGreaterThanOrEqual(799.5);
    await page.context().close();
  });
});
