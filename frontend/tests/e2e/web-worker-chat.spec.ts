import path from 'node:path';
import { chromium, expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import { fakeServer } from '../helpers/fake-cs';
import { signInWeb, webOptions } from '../helpers/web-accounts';

type FakeHistory = Parameters<typeof fakeServer>[1];
type FakeServer = ReturnType<typeof fakeServer>;
type FakeMessage = NonNullable<FakeHistory extends Map<number, infer M> ? M : never>[number];

const assetsDir = path.resolve('.run/web-chat/client');
const conv1 = (history: FakeHistory) => history.get(1) ?? [];

/** A fake chat server plus the bridge that relays to it, and one Chromium context to browse it with. */
async function harness(node: string, seed: FakeMessage[] = []) {
  const history: FakeHistory = new Map([[1, seed]]);
  let fixture: FakeServer = fakeServer(node, history, { http: true, fanout: true });
  const port = await fixture.listen();
  const server = `127.0.0.1:${port}`;
  const httpPort = Number(new URL(fixture.httpUrl!).port);
  const bridge = await startWebServer(webOptions(server, assetsDir, fixture.httpUrl));
  const browser: Browser = await chromium.launch({ headless: true });
  const context: BrowserContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  return {
    history,
    server,
    bridge,
    context,
    get fixture() { return fixture; },
    /** The same chat server on the same port, with the same history; a freshly closed port can sit in TIME_WAIT for a moment. */
    async restart() {
      const deadline = Date.now() + 2000;
      for (;;) {
        const next = fakeServer(node, history, { http: true, httpPort, fanout: true });
        try {
          await next.listen(port);
          fixture = next;
          return;
        } catch (err) {
          await next.close().catch(() => undefined);
          if (Date.now() > deadline) throw err;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
    },
    async dispose() {
      await browser.close();
      await bridge.close();
      await fixture.close();
    },
  };
}

async function signIn(page: Page, server: string, name = 'alice') {
  await signInWeb(page, name);
}

async function send(page: Page, body: string) {
  const input = page.getByLabel('Message', { exact: true });
  await input.fill(body);
  await input.press('Enter');
}

const messages = (page: Page) => page.getByTestId('chat-message');
/** The message whose body is exactly `body`; a substring match would also hit `queued 10` for `queued 1`. */
const message = (page: Page, body: string) => messages(page).filter({ has: page.getByText(body, { exact: true }) });
const online = (page: Page) => expect(page.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
/** Nothing is selected until the person picks a chat, and a page that has just started or restarted holds no selection. */
const open = (page: Page) => page.getByRole('button', { name: /^Conversation 1\b/ }).click();

test.describe('browser engine Worker', () => {
  test('keeps history and the queued outbox across a reload, then delivers the outbox', async () => {
    test.setTimeout(90_000);
    const h = await harness('cs-worker-reload');
    try {
      const page = await h.context.newPage();
      await page.goto(h.bridge.url);
      await signIn(page, h.server);
      await online(page);
      await open(page);
      await send(page, 'one');
      await expect(message(page, 'one')).toHaveAttribute('data-state', 'sent');

      await h.fixture.close();
      await send(page, 'two');
      await expect(message(page, 'two')).toHaveAttribute('data-state', 'pending');

      // The session cookie survives the reload, so the page restores itself instead of showing the form.
      await page.reload();
      await open(page);
      await expect(message(page, 'one')).toHaveAttribute('data-state', 'sent');
      await expect(message(page, 'two')).toHaveAttribute('data-state', 'pending');
      await expect(message(page, 'two')).toContainText('Sending…');

      await h.restart();
      await expect(message(page, 'two')).toHaveAttribute('data-state', 'sent', { timeout: 30_000 });
      await expect(message(page, 'one')).toHaveCount(1);
      await expect(message(page, 'two')).toHaveCount(1);
      expect(conv1(h.history).map((m) => m.body)).toEqual(['one', 'two']);
    } finally {
      await h.dispose();
    }
  });

  test('a second tab with the same identity is told the chat is open elsewhere', async () => {
    test.setTimeout(60_000);
    const h = await harness('cs-worker-second-tab');
    try {
      const first = await h.context.newPage();
      await first.goto(h.bridge.url);
      await signIn(first, h.server);
      await online(first);

      const second = await h.context.newPage();
      // The tabs share one cookie jar: the second restores the session by itself, finds the chat held, and offers to take it over.
      await second.goto(h.bridge.url);
      await expect(second.getByText('Chat is open in another tab')).toBeVisible();
      await expect(second.getByRole('button', { name: 'Use here' })).toBeVisible();
      await expect(first.getByText('Chat is open in another tab')).toHaveCount(0);
      await online(first);

      // Taking the chat over puts the first tab on hold, and it says it moved rather than that it was never here.
      await second.getByRole('button', { name: 'Use here' }).click();
      await expect(first.getByRole('heading', { name: 'Chat moved to another tab' })).toBeVisible();
      await expect(first.getByText('Chat is open in another tab')).toHaveCount(0);
      await expect(first.getByRole('button', { name: 'Use here' })).toBeFocused();
    } finally {
      await h.dispose();
    }
  });

  test('"Use here" while the first tab is saving loses no queued message and delivers each once', async () => {
    test.setTimeout(120_000);
    const h = await harness('cs-worker-use-here');
    try {
      const a = await h.context.newPage();
      await a.goto(h.bridge.url);
      await signIn(a, h.server);
      await online(a);
      await open(a);
      const b = await h.context.newPage();
      await b.goto(h.bridge.url);
      await expect(b.getByRole('button', { name: 'Use here' })).toBeVisible();

      await h.fixture.close();
      const bodies = Array.from({ length: 20 }, (_, i) => `queued ${i + 1}`);
      for (const body of bodies) await send(a, body);
      await expect(messages(a)).toHaveCount(20);
      // Straight after the last send: its save may still be in flight in the first tab's Worker.
      await b.getByRole('button', { name: 'Use here' }).click();

      await expect(a.getByRole('heading', { name: 'Chat moved to another tab' })).toBeVisible();
      await open(b);
      await expect(messages(b)).toHaveCount(20, { timeout: 30_000 });
      for (const body of bodies) await expect(message(b, body)).toHaveAttribute('data-state', 'pending');

      await h.restart();
      await expect(b.locator('[data-testid="chat-message"][data-state="sent"]')).toHaveCount(20, { timeout: 60_000 });
      const delivered = conv1(h.history).map((m) => m.body);
      expect([...delivered].sort()).toEqual([...bodies].sort());
      const sends = h.fixture.received.filter((r) => r.payload.body !== undefined);
      expect(new Set(sends.map((r) => r.payload.client_msg_id)).size).toBe(20);
    } finally {
      await h.dispose();
    }
  });

  /** Records everything the Worker posts to the page, and every long task on the page's main thread. */
  async function watchPage(context: BrowserContext) {
    await context.addInitScript(() => {
      const seen = new Map<string, number>();
      (window as unknown as { __seen: Map<string, number> }).__seen = seen;
      const Original = window.Worker;
      window.Worker = class extends Original {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options);
          this.addEventListener('message', (event: MessageEvent<{ type?: string; byConv?: Record<string, { key: string; state: string }[]>; upsert?: { key: string; state: string }[] }>) => {
            const data = event.data;
            const lists = data.type === 'snapshot' ? Object.values(data.byConv ?? {}) : data.type === 'delta' ? [data.upsert ?? []] : [];
            for (const list of lists) for (const m of list) if (m.state === 'sent') seen.set(m.key, (seen.get(m.key) ?? 0) + 1);
          });
        }
      };
    });
  }
  const startLongTaskObserver = (page: Page) => page.evaluate(() => {
    const long: { startTime: number; duration: number }[] = [];
    (window as unknown as { __long: typeof long }).__long = long;
    new PerformanceObserver((list) => { for (const e of list.getEntries()) long.push({ startTime: e.startTime, duration: e.duration }); }).observe({ type: 'longtask' });
  });
  const longTasks = (page: Page) => page.evaluate(() => (window as unknown as { __long: { startTime: number; duration: number }[] }).__long.filter((e) => e.duration > 50));
  const seenKeys = (page: Page) => page.evaluate(() => [...(window as unknown as { __seen: Map<string, number> }).__seen]);

  test('shows every message of a live 1,000-message burst once, with no long task', async ({ browserName: _browserName }, info) => {
    test.setTimeout(120_000);
    const h = await harness('cs-worker-burst');
    try {
      await watchPage(h.context);
      const page = await h.context.newPage();
      await page.goto(h.bridge.url);
      await startLongTaskObserver(page);
      await signIn(page, h.server, 'carol');
      await online(page);
      await open(page);
      // Paced so each Worker delta stays under the 300-message snapshot threshold, as live traffic does.
      for (let batch = 0; batch < 40; batch++) {
        for (let i = 1; i <= 25; i++) {
          const seq = batch * 25 + i;
          h.fixture.push(1, seq, `burst ${seq}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await expect(message(page, 'burst 1000')).toHaveCount(1, { timeout: 60_000 });
      await expect.poll(async () => (await seenKeys(page)).length, { timeout: 30_000 }).toBe(1000);
      const seen = new Map(await seenKeys(page));
      expect([...seen.keys()].sort()).toEqual(Array.from({ length: 1000 }, (_, i) => `1:${i + 1}`).sort());
      expect([...seen.values()].every((count) => count === 1)).toBe(true);

      const long = await longTasks(page);
      await info.attach('no-longtask-during-writes', { body: JSON.stringify({ metric: 'no-longtask-during-writes', longTasks: long }), contentType: 'application/json' });
      expect(long).toEqual([]);
    } finally {
      await h.dispose();
    }
  });

  test('catching up on 1,000 stored messages shows the newest page with no long task', async ({ browserName: _browserName }, info) => {
    test.setTimeout(120_000);
    // v1: a new device takes the too_far snapshot (newest 50), so the 1,000 arrive as a catch-up: the device is synced,
    // goes offline while they are sent, and reconnects to one getDifference page of 1,000.
    const h = await harness('cs-worker-bulk', [{ seq: 1, body: 'bulk 0', sender: 'bob' }]);
    try {
      const page = await h.context.newPage();
      await page.goto(h.bridge.url);
      await startLongTaskObserver(page);
      await signIn(page, h.server);
      await online(page);
      await open(page);
      await expect(message(page, 'bulk 0')).toHaveCount(1);
      h.fixture.offline('alice');
      await expect(page.getByTestId('web-status')).not.toHaveAttribute('data-state', 'online');
      for (let n = 1; n <= 1000; n++) h.fixture.hold(1, n + 1, `bulk ${n}`);
      h.fixture.online('alice');
      await expect(message(page, 'bulk 1000')).toHaveCount(1, { timeout: 60_000 });
      await expect(message(page, 'bulk 801')).toHaveCount(1);
      const long = await longTasks(page);
      await info.attach('no-longtask-during-writes (catch-up)', { body: JSON.stringify({ metric: 'no-longtask-during-writes', longTasks: long }), contentType: 'application/json' });
      expect(long).toEqual([]);
    } finally {
      await h.dispose();
    }
  });
});
