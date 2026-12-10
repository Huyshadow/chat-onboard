import path from 'node:path';
import { chromium, expect, test, type Browser, type ElectronApplication, type Page } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import { FrameType } from '../../src/chat/adapters/server/frame';
import { fakeServer } from '../helpers/fake-cs';
import { signInWeb, webOptions } from '../helpers/web-accounts';
import { launchApp, signInDesktop } from './helpers';

// v1/3 receipts (spec §6.4, F2a, F9, G6, G12): DELIVERED goes up to the chat's last_msg_id in one frame for all chats,
// READ is debounced 300 ms, never past last_msg_id; both are held while a pts gap is open. READ is also my own `read` update (so my other devices set read_id and
// unread 0 without opening the chat). Others' receipts are RECEIPT watermarks saved to conv_receipts and shown per member.
// Every flow runs on the desktop (Electron chat process + SQLite) and on the web (the page's Worker + IndexedDB).
//
// The chat server is the in-repo fake CS at protocol v7 (receipts as core/application/chat/receipts.go keeps them):
// `received` holds every frame a client sent, `dropNextBatch` loses one MSG_BATCH, `offline` refuses a user's connections.

type Platform = 'desktop' | 'web';
type History = Parameters<typeof fakeServer>[1];

const assetsDir = path.resolve('.run/web-chat/client');
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Client {
  /** The window (or tab) showing the app; replaced by `restart` on the desktop. */
  page: Page;
  /** The app is closed and started again on the same profile (desktop), or the tab reloaded (web). */
  restart(): Promise<void>;
  close(): Promise<void>;
}

/** One fake CS (with HTTP and fanout) and, for the web, the bridge in front of it and one Chromium. */
async function stack(history: History) {
  const fake = fakeServer('cs-v1-receipts', history, { http: true, fanout: true, tooFar: true });
  const port = await fake.listen();
  let bridge: Awaited<ReturnType<typeof startWebServer>> | null = null;
  let browser: Browser | null = null;
  const apps: ElectronApplication[] = [];
  return {
    fake,
    /** Signs `login` in on a new device (a fresh profile). With `openChat`, the conversation 1 is open on it. */
    async open(platform: Platform, login: string, openChat = false): Promise<Client> {
      let client: Client;
      if (platform === 'desktop') {
        const first = await launchApp({ chatPort: port });
        apps.push(first.app);
        await signInDesktop(first.page, login);
        let current = first;
        client = {
          get page() { return current.page; },
          async restart() {
            await current.app.close();
            current = await launchApp({ userDataDir: first.userDataDir, chatPort: port });
            apps.push(current.app);
          },
          close: () => current.app.close(),
        } as Client;
        await expect(statusOf(platform, client.page)).toHaveAttribute('data-state', 'online', { timeout: 20_000 });
      } else {
        bridge ??= await startWebServer(webOptions(`127.0.0.1:${port}`, assetsDir, fake.httpUrl));
        browser ??= await chromium.launch({ headless: true });
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        const page = await context.newPage();
        await page.goto(bridge.url);
        await signInWeb(page, login);
        client = { page, restart: () => page.reload().then(() => undefined), close: () => context.close() };
        await expect(statusOf(platform, page)).toHaveAttribute('data-state', 'online', { timeout: 20_000 });
      }
      if (openChat) await conversation(client.page).click();
      return client;
    },
    async dispose() {
      for (const app of apps) await app.close().catch(() => undefined);
      await browser?.close();
      await bridge?.close();
      await fake.close();
    },
  };
}

type Stack = Awaited<ReturnType<typeof stack>>;

const statusOf = (platform: Platform, page: Page) => page.getByTestId(platform === 'desktop' ? 'chat-status' : 'web-status');
const conversation = (page: Page) => page.getByRole('navigation', { name: 'Conversations' }).getByRole('button', { name: /^Conversation 1\b/ });
const conversationRow = (page: Page) => page.getByRole('navigation', { name: 'Conversations' }).locator('li[data-unread]');
const composer = (page: Page) => page.getByLabel('Message', { exact: true });
const message = (page: Page, body: string) => page.getByTestId('chat-message').filter({ has: page.getByText(body, { exact: true }) });
/** The tick column of one message: only the conversation's last message of mine carries a state. */
const tick = (page: Page, body: string) => message(page, body).locator('.chat-tick');

async function send(page: Page, body: string) {
  await composer(page).fill(body);
  await composer(page).press('Enter');
  await expect(composer(page)).toHaveValue('');
}

/** What one user's devices told the server, by frame: `up_to` of every READ, and of every DELIVERED item of a conversation. */
const reads = (s: Stack, user: string) => s.fake.received.filter((f) => f.type === FrameType.Read && f.user === user).map((f) => f.payload.up_to as number);
const delivered = (s: Stack, user: string, conv: number) =>
  s.fake.received.filter((f) => f.type === FrameType.Delivered && f.user === user)
    .flatMap((f) => (f.payload.items as { conv_id: number; up_to: number }[]).filter((i) => i.conv_id === conv).map((i) => i.up_to));

const range = (from: number, to: number, body: (n: number) => string, sender?: string) =>
  Array.from({ length: to - from + 1 }, (_, i) => ({ seq: from + i, body: body(from + i), ...(sender && { sender }) }));

for (const platform of ['desktop', 'web'] as const) {
  test.describe(`v1 receipts on the ${platform}`, () => {
    test('A sends, B online → A sees Delivered; B opens the chat → A sees Seen within about a second', async () => {
      test.setTimeout(120_000);
      const s = await stack(new Map([[1, [{ seq: 1, sender: 'bob', body: 'hi alice' }]]]));
      try {
        const alice = await s.open(platform, 'alice', true);
        const bob = await s.open(platform, 'bob');
        await expect(message(alice.page, 'hi alice')).toHaveCount(1);

        await send(alice.page, 'ping bob');
        await expect(message(alice.page, 'ping bob')).toHaveAttribute('data-state', 'sent', { timeout: 15_000 });
        // Bob's chat is closed: his device has it (committed), so DELIVERED reaches alice.
        await expect(tick(alice.page, 'ping bob')).toHaveAttribute('data-receipt', 'Delivered', { timeout: 10_000 });
        expect(reads(s, 'bob')).toEqual([]);

        const opened = Date.now();
        await conversation(bob.page).click();
        await expect(tick(alice.page, 'ping bob')).toHaveAttribute('data-receipt', 'Seen', { timeout: 3_000 });
        // READ is debounced 300 ms, so Seen cannot come before it and a second or so after the open is the budget.
        expect(Date.now() - opened).toBeLessThan(3_000);
        expect(reads(s, 'bob')).toEqual([2]);
      } finally {
        await s.dispose();
      }
    });

    test("B reads on the laptop → B's phone shows unread 0 without opening the chat, and sends no READ of its own", async () => {
      test.setTimeout(120_000);
      const s = await stack(new Map([[1, range(1, 3, (n) => `unread ${n}`, 'alice')]]));
      try {
        const laptop = await s.open(platform, 'bob');
        const phone = await s.open(platform, 'bob');
        expect(new Set(s.fake.connected().filter((c) => c.user === 'bob').map((c) => c.device)).size).toBe(2);
        // The unread count is the client's (G6): 3 on both devices before anyone reads.
        await expect(conversationRow(laptop.page)).toHaveAttribute('data-unread', 'true', { timeout: 15_000 });
        await expect(conversationRow(phone.page)).toHaveAttribute('data-unread', 'true', { timeout: 15_000 });

        await conversation(laptop.page).click();
        await expect(message(laptop.page, 'unread 3')).toHaveCount(1);
        await expect(conversationRow(laptop.page)).toHaveAttribute('data-unread', 'false', { timeout: 5_000 });
        // The phone gets the `read` update (push or getDifference) and sets read_id: unread 0, chat never opened.
        await expect(conversationRow(phone.page)).toHaveAttribute('data-unread', 'false', { timeout: 10_000 });
        await expect(message(phone.page, 'unread 3')).toHaveCount(0);
        // One READ in all: the phone learnt it from the log, it does not read again.
        await wait(1_000);
        expect(reads(s, 'bob')).toEqual([3]);
      } finally {
        await s.dispose();
      }
    });

    test('a message is missing at B → no Delivered or Seen on it until it is filled, then one DELIVERED or READ up to the head', async () => {
      test.setTimeout(120_000);
      const s = await stack(new Map([[1, range(1, 2, (n) => `msg ${n}`, 'alice')]]));
      try {
        const alice = await s.open(platform, 'alice', true);
        const bob = await s.open(platform, 'bob', true);
        await expect(message(alice.page, 'msg 2')).toHaveCount(1);
        await expect(message(bob.page, 'msg 2')).toHaveCount(1);
        // Both caught up and quiet: whatever each said about 1–2 is said before the hole opens.
        await expect.poll(() => delivered(s, 'bob', 1).at(-1) ?? 0, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
        await wait(1_000);

        // The first getDifference after the hole fails once, so the hole stays open for the gap timer plus a backoff.
        s.fake.failNext.add('difference');
        const asksAtPush = s.fake.httpAsked.filter((a) => a.user === 'bob').length;
        s.fake.dropNextBatch('bob');
        s.fake.push(1, 3, 'lost');
        s.fake.push(1, 4, 'after');
        await expect(message(alice.page, 'after')).toHaveCount(1);
        // 4 shows at once; 3 is a hole until getDifference fetches it.
        await expect(message(bob.page, 'after')).toHaveCount(1);
        await expect(message(bob.page, 'lost')).toHaveCount(0);
        // The gap is open at bob: alice's last message says Sent, not Delivered.
        await expect(tick(alice.page, 'after')).toHaveAttribute('data-receipt', 'Sent');
        // Held, not capped: while the gap is open bob sends no DELIVERED or READ at all.
        const framesAtPush = s.fake.received.length;
        await wait(300);
        expect(s.fake.received.slice(framesAtPush).filter((f) => f.user === 'bob' && (f.type === FrameType.Delivered || f.type === FrameType.Read))).toEqual([]);

        await expect(message(bob.page, 'lost')).toHaveCount(1, { timeout: 10_000 });
        // The fill closes the gap: one receipt up to 4, and alice sees it. Bob's chat is open, so his held READ goes and
        // covers DELIVERED (a read implies delivered); with the chat closed it would be one DELIVERED.
        const upTo4 = () => [...delivered(s, 'bob', 1), ...reads(s, 'bob')].filter((n) => n === 4).length;
        await expect.poll(upTo4, { timeout: 5_000 }).toBe(1);
        await expect(tick(alice.page, 'after')).toHaveAttribute('data-receipt', /^(Delivered|Seen)$/, { timeout: 5_000 });
        await wait(1_000);
        expect(upTo4()).toBe(1);
        // Ordered on the wire: bob said nothing about 3 or 4 (DELIVERED or READ) until his getDifference had brought 3.
        const pastTheHole = s.fake.received.filter((f) => f.user === 'bob' && (f.type === FrameType.Delivered || f.type === FrameType.Read)
          && ((f.payload.items as { up_to: number }[] | undefined) ?? [f.payload as { up_to: number }]).some((i) => i.up_to >= 3));
        expect(pastTheHole.length).toBeGreaterThan(0);
        for (const f of pastTheHole) expect(f.asks, 'a getDifference came before it').toBeGreaterThan(asksAtPush);
      } finally {
        await s.dispose();
      }
    });

    test('B has the chat open across a gap → READ is held, then one READ up to the head and A sees Seen', async () => {
      test.setTimeout(120_000);
      const s = await stack(new Map([[1, range(1, 2, (n) => `open ${n}`, 'alice')]]));
      try {
        const alice = await s.open(platform, 'alice', true);
        const bob = await s.open(platform, 'bob', true);
        await expect(message(bob.page, 'open 2')).toHaveCount(1);
        await expect.poll(() => reads(s, 'bob').at(-1) ?? 0, { timeout: 10_000 }).toBe(2);
        await wait(1_000);

        s.fake.failNext.add('difference');
        s.fake.dropNextBatch('bob');
        s.fake.push(1, 3, 'gap lost');
        s.fake.push(1, 4, 'gap after');
        // 4 is drawn in bob's open chat above the hole; nothing is read past 2 while 3 is missing.
        await expect(message(bob.page, 'gap after')).toHaveCount(1);
        await expect(message(bob.page, 'gap lost')).toHaveCount(0);
        expect(reads(s, 'bob').filter((n) => n > 2)).toEqual([]);
        await expect(tick(alice.page, 'gap after')).not.toHaveAttribute('data-receipt', 'Seen');

        // The fill closes the gap: the held READ goes once, up to 4, and alice sees Seen.
        await expect(message(bob.page, 'gap lost')).toHaveCount(1, { timeout: 10_000 });
        await expect.poll(() => reads(s, 'bob').filter((n) => n > 2), { timeout: 5_000 }).toEqual([4]);
        await expect(tick(alice.page, 'gap after')).toHaveAttribute('data-receipt', 'Seen', { timeout: 5_000 });
        await wait(1_000);
        expect(reads(s, 'bob').filter((n) => n > 2)).toEqual([4]);
      } finally {
        await s.dispose();
      }
    });

    test('B offline reads the cached chat, reconnects → one READ is sent and A sees Seen once', async () => {
      test.setTimeout(120_000);
      const s = await stack(new Map([[1, range(1, 3, (n) => `cached ${n}`, 'alice')]]));
      try {
        const alice = await s.open(platform, 'alice', true);
        const bob = await s.open(platform, 'bob');
        await expect(message(alice.page, 'cached 3')).toHaveCount(1);
        // Bob's device has the chat cached (the newest page loads after catch-up, unopened) and said it delivered it.
        await expect(conversationRow(bob.page)).toContainText('cached 3', { timeout: 15_000 });
        await expect(tick(alice.page, 'cached 3')).toHaveAttribute('data-receipt', 'Delivered', { timeout: 10_000 });

        s.fake.offline('bob');
        await expect(statusOf(platform, bob.page)).not.toHaveAttribute('data-state', 'online', { timeout: 15_000 });
        await conversation(bob.page).click();
        await expect(message(bob.page, 'cached 3')).toHaveCount(1);
        // Owed, not sent: the server has not heard of it, and alice still says Delivered.
        await wait(1_000);
        expect(reads(s, 'bob')).toEqual([]);
        await expect(tick(alice.page, 'cached 3')).toHaveAttribute('data-receipt', 'Delivered');

        s.fake.online('bob');
        await expect(statusOf(platform, bob.page)).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
        await expect(tick(alice.page, 'cached 3')).toHaveAttribute('data-receipt', 'Seen', { timeout: 10_000 });
        await wait(1_000);
        expect(reads(s, 'bob')).toEqual([3]);
      } finally {
        await s.dispose();
      }
    });

    test('group of 3: two members read → "Seen by 2" with their names', async () => {
      test.setTimeout(150_000);
      const s = await stack(new Map([[1, range(1, 2, (n) => `old ${n}`, 'alice')]]));
      try {
        const alice = await s.open(platform, 'alice', true);
        const bob = await s.open(platform, 'bob');
        const carol = await s.open(platform, 'carol');
        await send(alice.page, 'to the group');
        await expect(message(alice.page, 'to the group')).toHaveAttribute('data-state', 'sent', { timeout: 15_000 });
        // Two devices have it, none has read it.
        await expect(tick(alice.page, 'to the group')).toHaveAttribute('data-receipt', 'Delivered', { timeout: 10_000 });

        await conversation(bob.page).click();
        await expect(tick(alice.page, 'to the group')).toHaveAttribute('data-seen-count', '1', { timeout: 5_000 });
        await expect(tick(alice.page, 'to the group')).toHaveAttribute('title', 'Seen by 1: bob');

        await conversation(carol.page).click();
        await expect(tick(alice.page, 'to the group')).toHaveAttribute('data-seen-count', '2', { timeout: 5_000 });
        await expect(tick(alice.page, 'to the group')).toHaveAttribute('data-receipt', 'Seen');
        await expect(tick(alice.page, 'to the group')).toHaveAttribute('title', /^Seen by 2: (bob, carol|carol, bob)$/);
      } finally {
        await s.dispose();
      }
    });

    test('restart A → the ticks are the same, from conv_receipts with the server out of reach', async () => {
      test.setTimeout(150_000);
      const s = await stack(new Map([[1, [{ seq: 1, sender: 'bob', body: 'hi alice' }]]]));
      try {
        const alice = await s.open(platform, 'alice', true);
        const bob = await s.open(platform, 'bob', true);
        await send(alice.page, 'seen before the restart');
        await expect(tick(alice.page, 'seen before the restart')).toHaveAttribute('data-receipt', 'Seen', { timeout: 15_000 });
        await expect(tick(alice.page, 'seen before the restart')).toHaveAttribute('data-seen-count', '1');
        // Let alice's engine flush the watermark to conv_receipts, then cut her off so nothing can be re-sent to her.
        await wait(1_500);
        s.fake.offline('alice');
        await expect(statusOf(platform, alice.page)).not.toHaveAttribute('data-state', 'online', { timeout: 15_000 });

        await alice.restart();
        await expect(conversation(alice.page)).toBeVisible({ timeout: 30_000 });
        await conversation(alice.page).click();
        await expect(message(alice.page, 'seen before the restart')).toHaveCount(1, { timeout: 15_000 });
        await expect(statusOf(platform, alice.page)).not.toHaveAttribute('data-state', 'online');
        await expect(tick(alice.page, 'seen before the restart')).toHaveAttribute('data-receipt', 'Seen', { timeout: 10_000 });
        await expect(tick(alice.page, 'seen before the restart')).toHaveAttribute('data-seen-count', '1');
        await expect(tick(alice.page, 'seen before the restart')).toHaveAttribute('title', 'Seen by 1: bob');
        void bob;
      } finally {
        await s.dispose();
      }
    });
  });
}
