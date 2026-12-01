import path from 'node:path';
import { chromium, expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { startWebServer } from '../../scripts/web/server';
import { FrameType } from '../../src/chat/adapters/server/frame';
import { fakeServer } from '../helpers/fake-cs';
import { signInWeb, webOptions } from '../helpers/web-accounts';

// One writer per browser: the Worker holds a Web Lock (`chat:<user>@<server>`) for the tab's tenure, and the store fences
// writes by `meta.writerEpoch`. These specs pin the failure cases: a crashed holder, a simultaneous open, a blocked tab's
// side effects, and a send straight before a second tab opens.

type FakeHistory = Parameters<typeof fakeServer>[1];
type FakeServer = ReturnType<typeof fakeServer>;

const assetsDir = path.resolve('.run/web-chat/client');
const BLOCKED = 'Chat is open in another tab';

async function harness(node: string) {
  const history: FakeHistory = new Map([[1, []]]);
  let fixture: FakeServer = fakeServer(node, history, { http: true, fanout: true });
  const port = await fixture.listen();
  const server = `127.0.0.1:${port}`;
  const httpPort = Number(new URL(fixture.httpUrl!).port);
  const bridge = await startWebServer(webOptions(server, assetsDir, fixture.httpUrl));
  const browser: Browser = await chromium.launch({ headless: true });
  const context: BrowserContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  return {
    history,
    bridge,
    context,
    get fixture() { return fixture; },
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

const online = (page: Page) => expect(page.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
const blocked = (page: Page) => expect(page.getByText(BLOCKED)).toBeVisible({ timeout: 15_000 });
const open = (page: Page) => page.getByRole('button', { name: /^Conversation 1\b/ }).click();
const message = (page: Page, body: string) => page.getByTestId('chat-message').filter({ has: page.getByText(body, { exact: true }) });
const hellos = (fixture: FakeServer) => fixture.received.filter((r) => r.type === FrameType.Hello).length;

/** What a page settled into: running the chat, or told another tab holds it. */
const tabState = (page: Page) => page.evaluate((text) => {
  if (document.body.innerText.includes(text)) return 'blocked';
  return document.querySelector('[data-testid="web-status"]')?.getAttribute('data-state') === 'online' ? 'online' : 'pending';
}, BLOCKED);

/** Chat locks held in this origin, seen from any page: Web Locks are per origin, Workers included. */
const heldChatLocks = (page: Page) => page.evaluate(async () => (await navigator.locks.query()).held?.filter((l) => l.name?.startsWith('chat:')).length ?? 0);

/** Reads the chat database the Worker writes (not the session index): its writer epoch and outbox bodies. */
const readChatDb = (page: Page) => page.evaluate(async () => {
  const names = (await indexedDB.databases()).map((d) => d.name).filter((n): n is string => !!n && n !== 'chat-session');
  if (names.length !== 1) throw new Error(`expected one chat database, found ${JSON.stringify(names)}`);
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(names[0]!);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    const tx = db.transaction(['meta', 'messages'], 'readonly');
    const get = <T>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const epoch = await get(tx.objectStore('meta').get('writerEpoch') as IDBRequest<{ v: number } | undefined>);
    // v8: the outbox is the messages rows not yet sent (status pending, failed or uploading).
    const rows = await get(tx.objectStore('messages').getAll() as IDBRequest<{ body: string; status: string }[]>);
    return { epoch: epoch?.v ?? 0, outbox: rows.filter((r) => r.status !== 'sent').map((r) => r.body) };
  } finally {
    db.close();
  }
});

test.describe('multi-tab lock', () => {
  test('case 1: a crashed holder frees the chat for the next tab', async () => {
    test.setTimeout(60_000);
    const h = await harness('cs-lock-crash');
    try {
      const first = await h.context.newPage();
      await first.goto(h.bridge.url);
      await signInWeb(first, 'alice');
      await online(first);

      // A renderer crash, not a close: no unload handler, no Worker teardown. Only the browser can free the lock.
      const cdp = await h.context.newCDPSession(first);
      // Page.crash never answers: fire it and wait for the crash itself.
      const crashed = first.waitForEvent('crash');
      void cdp.send('Page.crash').catch(() => undefined);
      await crashed;

      const second = await h.context.newPage();
      await second.goto(h.bridge.url);
      await online(second);
      await expect(second.getByText(BLOCKED)).toHaveCount(0);
      expect(await heldChatLocks(second)).toBe(1);
    } finally {
      await h.dispose();
    }
  });

  test('case 2: two tabs opened at the same moment: exactly one runs the chat', async () => {
    test.setTimeout(120_000);
    const h = await harness('cs-lock-race');
    try {
      // Sign in once so both tabs restore the same session from the shared cookie, then free the lock.
      const seed = await h.context.newPage();
      await seed.goto(h.bridge.url);
      await signInWeb(seed, 'alice');
      await online(seed);
      await seed.close();

      for (let round = 0; round < 5; round++) {
        const a = await h.context.newPage();
        const b = await h.context.newPage();
        await Promise.all([a.goto(h.bridge.url), b.goto(h.bridge.url)]);
        await expect.poll(async () => [await tabState(a), await tabState(b)].sort(), { timeout: 15_000 }).toEqual(['blocked', 'online']);
        expect(await heldChatLocks(a)).toBe(1);
        await Promise.all([a.close(), b.close()]);
      }
    } finally {
      await h.dispose();
    }
  });

  test('case 3: the blocked tab opens no WebSocket, says no HELLO and writes nothing', async () => {
    test.setTimeout(60_000);
    const h = await harness('cs-lock-blocked');
    try {
      const first = await h.context.newPage();
      let firstSockets = 0;
      first.on('websocket', () => { firstSockets++; });
      await first.goto(h.bridge.url);
      await signInWeb(first, 'alice');
      await online(first);
      // Positive control: page.on('websocket') does see the Worker's socket, so zero below means none was opened.
      expect(firstSockets).toBeGreaterThan(0);

      const before = { hellos: hellos(h.fixture), db: await readChatDb(first) };

      const second = await h.context.newPage();
      const secondSockets: string[] = [];
      second.on('websocket', (ws) => secondSockets.push(ws.url()));
      await second.goto(h.bridge.url);
      await blocked(second);
      // Long enough for a reconnect, sync or outbox retry timer to have fired if anything had started one.
      await second.waitForTimeout(5_000);

      expect(secondSockets).toEqual([]);
      expect(hellos(h.fixture)).toBe(before.hellos);
      // The blocked Worker never opened the store: a fenced open would have bumped the epoch.
      expect((await readChatDb(first)).epoch).toBe(before.db.epoch);
      await online(first);
    } finally {
      await h.dispose();
    }
  });

  test('case 6: a send straight before a second tab opens makes one bubble, one outbox entry, one delivery', async () => {
    test.setTimeout(90_000);
    const h = await harness('cs-lock-send-then-open');
    try {
      const first = await h.context.newPage();
      await first.goto(h.bridge.url);
      await signInWeb(first, 'alice');
      await online(first);
      await open(first);

      // Offline, so the message stays in the outbox long enough to count it.
      await h.fixture.close();
      const input = first.getByLabel('Message', { exact: true });
      await input.fill('right before the new tab');
      await input.press('Enter');
      // No wait for the save: the second tab opens while the send may still be in flight.
      const second = await h.context.newPage();
      await second.goto(h.bridge.url);
      await blocked(second);

      await expect(message(first, 'right before the new tab')).toHaveCount(1);
      await expect(message(first, 'right before the new tab')).toHaveAttribute('data-state', 'pending');
      await expect.poll(async () => (await readChatDb(first)).outbox.filter((b) => b === 'right before the new tab').length).toBe(1);

      await h.restart();
      await expect(message(first, 'right before the new tab')).toHaveAttribute('data-state', 'sent', { timeout: 30_000 });
      await expect(message(first, 'right before the new tab')).toHaveCount(1);
      expect((h.history.get(1) ?? []).filter((m) => m.body === 'right before the new tab')).toHaveLength(1);
      const sends = h.fixture.sentItems.filter((r) => r.body === 'right before the new tab');
      expect(new Set(sends.map((r) => r.client_msg_id)).size).toBe(1);
    } finally {
      await h.dispose();
    }
  });
});
