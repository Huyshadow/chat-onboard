import fs from 'node:fs';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { chromium, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { startWebServer } from '../../../scripts/web/server';
import { FrameDecoder, FrameType, encodeFrame } from '../../../src/chat/adapters/server/frame';
import { fakeServer } from '../../helpers/fake-cs';
import { recordCheck } from '../../helpers/reaction/report';
import { signInWeb, webOptions } from '../../helpers/web-accounts';
import { launchApp, signInDesktop } from '../helpers';
import { installProbes } from './probes';
import { webClientDir } from './okr-b';
import { LONG_TASK_MS, messageRows, pageNow, pause, probeControl, readWindow } from './live';

// OKR criterion 5, check `no-longtask-during-writes`: the web page applies reaction state to its IndexedDB (in the page's Worker) while
// the UI thread must never be blocked. Two loads, each measured with the PerformanceObserver('longtask') probe on the UI thread:
//   W1  one log page of 200 rows: another member reacts to 200 messages in one REACT, the REACT_SIGNAL names all 200, the page pulls the
//       chat's react log once (GET /reacts/log) and the store folds and applies 200 rows.
//   W2  a SIGNAL burst: 100 REACT frames of 2 ops each, 10 ms apart (200 signalled messages, many re-signalled while a pull is in flight),
//       so the pulls and the store writes keep coming for the whole burst.
// The chat server is the protocol-v11 fake (tests/helpers/fake-cs.ts): the load is exact and needs no live stack. The DB lives in the
// Worker, so the main thread only receives the posted state and renders it: that is what the probe measures. A 120 ms control block
// proves the observer sees a long task at all.
// Web: the page's Worker owns the IndexedDB. Desktop: the DB lives in the "DeskFlow DB" utility process (SQLite) and the chat process
// writes through it, so the renderer's long-task probe sees only what reaches the UI thread (posts, IPC, render): the SQLite work itself
// cannot block the renderer, and what is measured is the renderer thread while those writes happen.
// Run: bash scripts/okr-b.sh dal   (web client built privately first; the desktop test runs when .vite/build exists, `DAL_DESKTOP=0` skips it)

const MESSAGES = 200;
const EMOJI = ['like', 'heart', 'haha', 'wow', 'sad', 'angry'];

/** A second member on the fake chat server's TCP port: it only sends REACT frames (everything it is pushed is dropped). */
class Reactor {
  private constructor(private readonly sock: net.Socket) {}
  static async connect(port: number, user: string): Promise<Reactor> {
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.setNoDelay(true);
    const decoder = new FrameDecoder();
    await new Promise<void>((resolve, reject) => {
      sock.on('error', reject);
      sock.on('data', (chunk) => { for (const f of decoder.push(chunk)) if (f.type === FrameType.HelloOK) resolve(); });
      sock.on('connect', () => sock.write(encodeFrame(FrameType.Hello, { v: 11, user, device: 'reactor', token: 'x', pts: 0 })));
    });
    return new Reactor(sock);
  }
  react(conv: number, ops: { msg: number; emoji: string }[]): void {
    this.sock.write(encodeFrame(FrameType.React, { conv, ops: ops.map((o) => ({ client_react_id: randomUUID(), msg: o.msg, op: 'add', emoji: o.emoji })) }));
  }
  close() { this.sock.destroy(); }
}

const chipTotal = (page: Page, body: string) => messageRows(page).filter({ has: page.getByText(body, { exact: true }) }).getByTestId('react-total');

async function measureDal(kind: 'web' | 'desktop'): Promise<void> {
  const history = new Map([[1, [{ seq: 1, body: 'seed 0', sender: 'alice' }]]]);
  const fake = fakeServer('cs-okr-dal', history, { http: true, fanout: true });
  const port = await fake.listen();
  const reactor = await Reactor.connect(port, 'bob');
  let bridge: Awaited<ReturnType<typeof startWebServer>> | null = null;
  let closeClient = async () => {};
  try {
    let page: Page;
    if (kind === 'web') {
      bridge = await startWebServer(webOptions(`127.0.0.1:${port}`, webClientDir(), fake.httpUrl));
      const browser = await chromium.launch({ headless: process.env.HEADED !== '1' });
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      await installProbes(ctx);
      page = await ctx.newPage();
      closeClient = async () => { await browser.close(); };
      await page.goto(bridge.url);
      await signInWeb(page, 'carol');
      await expect(page.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 20_000 });
    } else {
      const launched = await launchApp({ chatPort: port });
      const app: ElectronApplication = launched.app;
      closeClient = async () => { await app.close().catch(() => undefined); };
      page = launched.page;
      await installProbes(app.context());
      await page.reload();
      await page.waitForLoadState('domcontentloaded');
      await signInDesktop(page, 'carol');
      await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 20_000 });
    }
    await page.getByRole('button', { name: /^Conversation 1\b/ }).click();
    await expect(messageRows(page).filter({ hasText: 'seed 0' })).toHaveCount(1);

    // 200 more messages, live, paced under the Worker's snapshot threshold as real traffic is (25 per 25 ms).
    for (let batch = 0; batch < MESSAGES / 25; batch += 1) {
      for (let i = 1; i <= 25; i += 1) fake.push(1, 1 + batch * 25 + i, `dal ${1 + batch * 25 + i}`);
      await pause(25);
    }
    const last = 1 + MESSAGES;
    await expect(messageRows(page).filter({ has: page.getByText(`dal ${last}`, { exact: true }) })).toHaveCount(1, { timeout: 60_000 });
    await pause(500);

    // Stage 0: bob reacts to the 200 messages (200 log rows, seq 1..200). The receiver pulls the chat's log and applies it. On the web the
    // page reads it through the bridge: a 200-row page is about 25 KB, which the bridge's JSON cap (MAX_JSON_REPLY, 1 MiB) lets through
    // as it is (it used to refuse the old 4096-byte cap's overflow), so the status of every relayed log page goes into `measured`.
    const answered: number[] = [];
    if (kind === 'web') page.on('response', (r) => { if (new URL(r.url()).pathname === '/api/reacts/log' && r.request().method() === 'GET') answered.push(r.status()); });
    reactor.react(1, Array.from({ length: MESSAGES }, (_, i) => ({ msg: 2 + i, emoji: EMOJI[i % EMOJI.length]! })));
    await expect(chipTotal(page, `dal ${last}`)).toHaveText('1', { timeout: 30_000 });
    const finding = kind === 'web'
      ? `through the bridge as it is every log page was delivered: statuses ${[...new Set(answered)].join(',') || 'none'} (a 200-row page is about 25 KB, the bridge's JSON cap is 1 MiB)`
      : 'n/a on the desktop (the chat process pulls straight from the core)';
    if (kind === 'web') expect(answered.filter((s) => s !== 200), 'the bridge must deliver the 200-row log page').toEqual([]);
    await pause(500);

    // W1: the 200-row page. Bob reacts to the 200 messages again; the SIGNAL names all 200 and the page pulls the log once: one page of
    // 200 rows, so what is measured is the page folding and applying 200 messages' rows.
    const pullsBefore = fake.reactLogCalls.length;
    const w1Start = await pageNow(page);
    const w1Wall = Date.now();
    reactor.react(1, Array.from({ length: MESSAGES }, (_, i) => ({ msg: 2 + i, emoji: EMOJI[(i + 3) % EMOJI.length]! })));
    await expect(chipTotal(page, `dal ${last}`)).toHaveText('2', { timeout: 30_000 });
    const w1Done = Date.now() - w1Wall;
    await pause(500);
    const w1End = await pageNow(page);
    const w1Pulls = fake.reactLogCalls.slice(pullsBefore).filter((p) => p.user === 'carol');
    const w1Sizes = w1Pulls.map((p) => p.rows);
    const w1Max = Math.max(0, ...w1Sizes);
    expect(w1Max, `the 200 signalled messages must come as one log page of 200 rows (rows per pull: ${w1Sizes.join(', ')})`).toBe(MESSAGES);

    // W2: the SIGNAL burst, through the real path (on the web the bridge again).
    const w2PullsFrom = fake.reactLogCalls.length;
    const w2Start = await pageNow(page);
    for (let i = 0; i < 100; i += 1) {
      reactor.react(1, [{ msg: 2 + ((i * 2) % MESSAGES), emoji: EMOJI[(i + 1) % EMOJI.length]! }, { msg: 2 + ((i * 2 + 1) % MESSAGES), emoji: EMOJI[(i + 2) % EMOJI.length]! }]);
      await pause(10);
    }
    // The last message is named once more by the burst (i = 99), so its count reads 3 once the pulls drained.
    await expect(chipTotal(page, `dal ${last}`)).toHaveText('3', { timeout: 30_000 });
    await pause(1000);
    const w2End = await pageNow(page);
    const w2Pulls = fake.reactLogCalls.slice(w2PullsFrom).filter((p) => p.user === 'carol');

    const w1 = await readWindow(page, w1Start, w1End);
    const w2 = await readWindow(page, w2Start, w2End);
    const control = await probeControl(page);
    expect(control, 'the long-task observer did not see a 120 ms control block: a count of 0 would mean nothing').toBe(true);

    const store = kind === 'web' ? 'web/IndexedDB (Worker)' : 'desktop/SQLite (DB utility process, renderer probe)';
    const measured = `${store}, ${kind === 'desktop' ? 'headed Electron window' : process.env.HEADED === '1' ? 'headed Chromium' : 'headless Chromium'}: W1 one 200-row log page (${w1Pulls.length} pull(s), largest ${w1Max} rows, chip of the last message ${w1Done} ms after the REACT): `
      + `long tasks > ${LONG_TASK_MS} ms ${w1.longTasks} (longest reported task ${Math.round(w1.worstTaskMs)} ms; the observer reports tasks >= 50 ms); `
      + `W2 SIGNAL burst 100 REACT x 2 ops (${w2Pulls.length} pulls): long tasks > ${LONG_TASK_MS} ms ${w2.longTasks} (longest ${Math.round(w2.worstTaskMs)} ms); control 120 ms block seen: ${control}; FINDING: ${finding}`;
    recordCheck({
      row: 'dal', name: `no-longtask-during-writes-${kind}`, measured,
      threshold: `0 long tasks > ${LONG_TASK_MS} ms on the UI thread while applying a 200-row log page and a SIGNAL burst (${kind})`,
      status: w1.longTasks === 0 && w2.longTasks === 0 ? 'pass' : 'fail', tier: 'playwright',
    });
    console.log(`[okr dal] ${measured}`);
    expect(w1.longTasks, 'long tasks during the 200-row log page').toBe(0);
    expect(w2.longTasks, 'long tasks during the SIGNAL burst').toBe(0);
  } finally {
    reactor.close();
    await closeClient();
    await bridge?.close();
    await fake.close();
  }
}

test.describe('live OKR 5: no long task on the UI thread while the DAL writes', () => {
  test('web (IndexedDB): a log page of 200 rows and a SIGNAL burst, 0 long tasks > 50 ms', async () => {
    test.setTimeout(120_000);
    await measureDal('web');
  });

  test('desktop (SQLite): a log page of 200 rows and a SIGNAL burst, 0 long tasks > 50 ms in the renderer', async () => {
    test.setTimeout(150_000);
    test.skip(process.env.DAL_DESKTOP === '0' || !fs.existsSync('.vite/build/main.cjs'), 'no desktop build (.vite/build/main.cjs) or DAL_DESKTOP=0');
    await measureDal('desktop');
  });
});
