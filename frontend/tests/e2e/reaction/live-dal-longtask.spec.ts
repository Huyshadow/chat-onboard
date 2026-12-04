import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { startWebServer } from '../../../scripts/web/server';
import { FrameDecoder, FrameType, encodeFrame, type Frame } from '../../../src/chat/adapters/server/frame';
import { recordCheck } from '../../helpers/reaction/report';
import { observedPageUrl, signInWeb, webOptions } from '../../helpers/web-accounts';
import { launchApp, signInDesktop } from '../helpers';
import { installProbes } from './probes';
import { webClientDir } from './okr-b';
import {
  LIVE_SKIP, LONG_TASK_MS, WireDevice, accountName, addUsers, createGroup, liveEnv, login, messageRows, pageNow, pause, probeControl, readWindow, runId,
  type LiveEnv,
} from './live';

// OKR criterion 5, check `no-longtask-during-writes`: the web page applies reaction state to its IndexedDB (in the page's Worker) while
// the UI thread must never be blocked. Two loads, each measured with the PerformanceObserver('longtask') probe on the UI thread:
//   W1  one log page of 200 rows: another member reacts to 200 messages in one REACT, the REACT_SIGNAL names all 200, the page pulls the
//       chat's react log once (GET /reacts/log) and the store folds and applies 200 rows.
//   W2  a SIGNAL burst: 100 REACT frames of 2 ops each, 10 ms apart (200 signalled messages, many re-signalled while a pull is in flight),
//       so the pulls and the store writes keep coming for the whole burst.
// The chat server is the REAL stack of `scripts/test-live.sh ui` (Go core + CS + account service on Postgres and Redis); no fake server.
// The members are real accounts of this run (run-unique names) in one real group, and every message and reaction is a real frame on the
// CS's TCP port, so what the page pulls is what the core's log holds. The DB lives in the Worker, so the main thread only receives the
// posted state and renders it: that is what the probe measures. A 120 ms control block proves the observer sees a long task at all.
// Web: the page's Worker owns the IndexedDB. Desktop: the DB lives in the "DeskFlow DB" utility process (SQLite) and the chat process
// writes through it, so the renderer's long-task probe sees only what reaches the UI thread (posts, IPC, render): the SQLite work itself
// cannot block the renderer, and what is measured is the renderer thread while those writes happen.
//
// Two things a real backend decides that the old fake let the spec choose, and how they are handled here:
//   * Rate limits. The CS gives every device 20 taps / 20 messages a second (burst 40) and every account 60 a second (Redis windows).
//     A 200-op REACT is allowed once from a full device bucket (a batch bigger than the burst only needs a full bucket and leaves it in
//     debt), so each 200-op load comes from its OWN account and device (R1: stage 0, R2: W1), and the 100 x 2-op burst is spread over ten
//     more accounts (R3..R12: ten frames of 2 ops each, one every 100 ms = 20 taps/s per account, inside the limit). Every REACT_ACK_BATCH
//     must say OK: a RATE_LIMITED would mean the load was shaped by the limiter, not the page.
//     The 200 messages go out as 20 rounds of ten (one message from each of ten accounts, 25 ms apart): each device sends only 20, inside
//     its burst of 40, so the SEND limit never shapes them.
//   * Sequence numbers. The old fake let the spec name seq 1..201; here the core numbers the messages, so the spec reacts to the
//     server_id each SEND's ack returned (the highest one is the thread's last message).
// The log pulls are counted from the core's own `react.pull` lines (CHAT_LOG=debug, .run/live/ui-core.log): on the desktop the chat
// process pulls straight from the core, so no proxy in front of the page could see them. Only carol's device pulls in this chat.
// Run: bash scripts/okr/kr5-dal.sh   (or `bash scripts/test-live.sh ui tests/e2e/reaction/live-dal-longtask.spec.ts`; the web client
// is built privately first, the desktop test runs when .vite/build exists, `DAL_DESKTOP=0` skips it)

const MESSAGES = 200;
const SENDERS = 10;
const EMOJI = ['like', 'heart', 'haha', 'wow', 'sad', 'angry'];
const CORE_LOG = '.run/live/ui-core.log';

/** A member on the real chat server's TCP port that sends REACT batches of any size (WireDevice reacts one op at a time) and keeps each
 * batch's REACT_ACK_BATCH status. Everything it is pushed is dropped unread. */
class Reactor {
  private readonly decoder = new FrameDecoder();
  private readonly acks = new Map<string, (status: string) => void>();
  readonly errors: string[] = [];
  private opened: (() => void) | null = null;

  private constructor(private readonly sock: net.Socket, readonly user: string) {}

  static async connect(live: LiveEnv, user: string, device: string): Promise<Reactor> {
    const token = await login(live, user, device);
    const [host, port] = live.server.replace(/^localhost/, '127.0.0.1').split(':') as [string, string];
    const sock = net.connect({ host, port: Number(port) });
    sock.setNoDelay(true);
    const reactor = new Reactor(sock, user);
    await new Promise<void>((resolve, reject) => {
      reactor.opened = resolve;
      sock.on('error', reject);
      sock.on('data', (chunk) => reactor.onData(chunk));
      sock.on('connect', () => sock.write(encodeFrame(FrameType.Hello, { v: 11, user, device, token, pts: 0 })));
    });
    return reactor;
  }

  private onData(chunk: Buffer) {
    let frames: Frame[];
    try { frames = this.decoder.push(chunk); } catch (e) { this.errors.push((e as Error).message); return; }
    for (const f of frames) {
      const p = f.payload as { status?: string; ids?: string[] };
      if (f.type === FrameType.HelloOK) this.opened?.();
      else if (f.type === FrameType.ReactAckBatch) for (const id of p.ids ?? []) { this.acks.get(id)?.(p.status ?? '?'); this.acks.delete(id); }
      else if (f.type === FrameType.Error) this.errors.push(JSON.stringify(p));
    }
  }

  /** One REACT frame of `ops` (all `add`); resolves with the ACK's status (OK, RATE_LIMITED, RETRY) or 'timeout'. */
  react(conv: number, ops: { msg: number; emoji: string }[]): Promise<string> {
    const wire = ops.map((o) => ({ client_react_id: randomUUID(), msg: o.msg, op: 'add', emoji: o.emoji }));
    const done = new Promise<string>((resolve) => {
      this.acks.set(wire[0]!.client_react_id, resolve);
      setTimeout(() => { if (this.acks.delete(wire[0]!.client_react_id)) resolve('timeout'); }, 30_000);
    });
    this.sock.write(encodeFrame(FrameType.React, { conv, ops: wire }));
    return done;
  }

  close() { this.sock.destroy(); }
}

/** The `react.pull` lines the core wrote for `conv` after byte `from` of its log: one per GET /reacts/log it answered, with the rows it carried. */
function corePulls(conv: number, from: number): { since: number; rows: number }[] {
  const text = fs.readFileSync(path.resolve(CORE_LOG)).subarray(from).toString('utf8');
  const out: { since: number; rows: number }[] = [];
  for (const line of text.split('\n')) {
    if (!/\bmsg=react\.pull\b/.test(line)) continue;
    const at = (key: string) => new RegExp(`\\b${key}=(\\d+)`).exec(line)?.[1];
    if (Number(at('conv')) !== conv) continue;
    out.push({ since: Number(at('since')), rows: Number(at('rows')) });
  }
  return out;
}
const coreLogSize = () => fs.statSync(path.resolve(CORE_LOG)).size;

const chipTotal = (page: Page, body: string) => messageRows(page).filter({ has: page.getByText(body, { exact: true }) }).getByTestId('react-total');

async function measureDal(kind: 'web' | 'desktop', live: LiveEnv): Promise<void> {
  const run = runId();
  const viewer = accountName(run, 'carol');
  // R1..R12 are the other members; R1 owns the group. R1 reacts in stage 0, R2 in W1, R3..R12 send the messages and spread the burst.
  const members = Array.from({ length: 12 }, (_, i) => accountName(run, `r${String(i + 1).padStart(2, '0')}`));
  const title = `okr-dal-${run}`;
  addUsers(live, [viewer, ...members]);
  const conv = await createGroup(live, members[0]!, [...members.slice(1), viewer], title);
  const senders = await Promise.all(members.slice(2).map((u) => WireDevice.connect(live, u, 'sender')));
  const owner = await WireDevice.connect(live, members[0]!, 'sender');
  const [reactor1, reactor2, ...burst] = await Promise.all(members.map((u) => Reactor.connect(live, u, 'reactor')));
  const reactors = [reactor1!, reactor2!, ...burst];
  let bridge: Awaited<ReturnType<typeof startWebServer>> | null = null;
  let closeClient = async () => {};
  try {
    // One message before the viewer signs in: an empty conversation is not listed, and the old spec also started from a seed.
    const seed = await owner.send(conv, `seed 0 ${run}`);
    expect(seed?.status, 'the seed message was not saved').toBe('ok');

    let page: Page;
    if (kind === 'web') {
      bridge = await startWebServer(webOptions(live.server, webClientDir(), live.coreUrl));
      const browser = await chromium.launch({ headless: process.env.HEADED !== '1' });
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      await installProbes(ctx);
      page = await ctx.newPage();
      closeClient = async () => { await browser.close(); };
      await page.goto(observedPageUrl(bridge.url));
      await signInWeb(page, viewer, live.password);
      await expect(page.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
    } else {
      const launched = await launchApp({ live: { chatServer: live.server, authUrl: live.authUrl } });
      const app: ElectronApplication = launched.app;
      closeClient = async () => { await app.close().catch(() => undefined); };
      page = launched.page;
      await installProbes(app.context());
      await page.reload();
      await page.waitForLoadState('domcontentloaded');
      await signInDesktop(page, viewer);
      await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
    }
    await page.getByRole('button', { name: new RegExp(`^${title}\\b`) }).click({ timeout: 30_000 });
    await expect(messageRows(page).filter({ hasText: `seed 0 ${run}` })).toHaveCount(1, { timeout: 30_000 });

    // 200 more messages, live, from real members: 20 rounds of ten (one per sender account), 25 ms apart, so they reach the open page as
    // real traffic does. Each sender sends 20 messages in all, inside its device burst, so no SEND is rate limited.
    const sent: { body: string; id: number }[] = [];
    for (let round = 0; round < MESSAGES / SENDERS; round += 1) {
      const acks = await Promise.all(senders.map((s, n) => {
        const body = `dal ${run} ${round * SENDERS + n + 1}`;
        return s.send(conv, body).then((ack) => ({ body, ack }));
      }));
      for (const { body, ack } of acks) {
        expect(ack?.status, `"${body}" was not saved`).toBe('ok');
        sent.push({ body, id: ack!.server_id! });
      }
      await pause(25);
    }
    // The core numbered them: the thread's last message is the one with the highest server_id, and the ops name the ids it returned.
    sent.sort((a, b) => a.id - b.id);
    const ids = sent.map((m) => m.id);
    const last = sent[sent.length - 1]!.body;
    await expect(messageRows(page).filter({ has: page.getByText(last, { exact: true }) })).toHaveCount(1, { timeout: 60_000 });
    await pause(500);

    // Stage 0: R1 reacts to the 200 messages in ONE REACT (200 log rows). The receiver pulls the chat's log and applies it. On the web the
    // page reads it through the bridge: a 200-row page is about 25 KB, which the bridge's JSON cap (MAX_JSON_REPLY, 1 MiB) lets through
    // as it is, so the status of every relayed log page goes into `measured`.
    const answered: number[] = [];
    if (kind === 'web') page.on('response', (r) => { if (new URL(r.url()).pathname === '/api/reacts/log' && r.request().method() === 'GET') answered.push(r.status()); });
    const acks: Promise<string>[] = [];
    acks.push(reactor1!.react(conv, ids.map((msg, i) => ({ msg, emoji: EMOJI[i % EMOJI.length]! }))));
    await expect(chipTotal(page, last)).toHaveText('1', { timeout: 30_000 });
    const finding = kind === 'web'
      ? `through the bridge as it is every log page was delivered: statuses ${[...new Set(answered)].join(',') || 'none'} (a 200-row page is about 25 KB, the bridge's JSON cap is 1 MiB)`
      : 'n/a on the desktop (the chat process pulls straight from the core)';
    if (kind === 'web') expect(answered.filter((s) => s !== 200), 'the bridge must deliver the 200-row log page').toEqual([]);
    await pause(1500);

    // W1: the 200-row page. R2 reacts to the 200 messages (its own account and device, so inside the CS limits); the SIGNAL names all
    // 200 and the page pulls the log once: one page of 200 rows, so what is measured is the page folding and applying 200 messages' rows.
    const w1Log = coreLogSize();
    const w1Start = await pageNow(page);
    const w1Wall = Date.now();
    acks.push(reactor2!.react(conv, ids.map((msg, i) => ({ msg, emoji: EMOJI[(i + 3) % EMOJI.length]! }))));
    await expect(chipTotal(page, last)).toHaveText('2', { timeout: 30_000 });
    const w1Done = Date.now() - w1Wall;
    await pause(500);
    const w1End = await pageNow(page);
    const w1Pulls = corePulls(conv, w1Log);
    const w1Sizes = w1Pulls.map((p) => p.rows);
    const w1Max = Math.max(0, ...w1Sizes);
    expect(w1Max, `the 200 signalled messages must come as one log page of 200 rows (rows per pull: ${w1Sizes.join(', ')}; the core's react.pull lines in ${CORE_LOG})`).toBe(MESSAGES);

    // W2: the SIGNAL burst, through the real path (on the web the bridge again). Frame i is sent by one of ten accounts (R3..R12), each
    // of which therefore sends one frame of 2 ops every 100 ms: 20 taps a second, inside the device and account limits.
    const w2Log = coreLogSize();
    const w2Start = await pageNow(page);
    for (let i = 0; i < 100; i += 1) {
      acks.push(burst[i % burst.length]!.react(conv, [
        { msg: ids[(i * 2) % MESSAGES]!, emoji: EMOJI[(i + 1) % EMOJI.length]! },
        { msg: ids[(i * 2 + 1) % MESSAGES]!, emoji: EMOJI[(i + 2) % EMOJI.length]! },
      ]));
      await pause(10);
    }
    // The last message is named once more by the burst (i = 99), so its count reads 3 once the pulls drained.
    await expect(chipTotal(page, last)).toHaveText('3', { timeout: 30_000 });
    await pause(1000);
    const w2End = await pageNow(page);
    const w2Pulls = corePulls(conv, w2Log);
    // Every batch must have been decided, not limited: the load is the page's, not the limiter's.
    const statuses = await Promise.all(acks);
    expect(statuses.filter((s) => s !== 'OK'), 'every REACT must be answered OK (a RATE_LIMITED means the CS shaped the load)').toEqual([]);

    const w1 = await readWindow(page, w1Start, w1End);
    const w2 = await readWindow(page, w2Start, w2End);
    const control = await probeControl(page);
    expect(control, 'the long-task observer did not see a 120 ms control block: a count of 0 would mean nothing').toBe(true);

    const store = kind === 'web' ? 'web/IndexedDB (Worker)' : 'desktop/SQLite (DB utility process, renderer probe)';
    const measured = `real stack, ${store}, ${kind === 'desktop' ? 'headed Electron window' : process.env.HEADED === '1' ? 'headed Chromium' : 'headless Chromium'}: W1 one 200-row log page (${w1Pulls.length} pull(s), largest ${w1Max} rows, chip of the last message ${w1Done} ms after the REACT): `
      + `long tasks > ${LONG_TASK_MS} ms ${w1.longTasks} (longest reported task ${Math.round(w1.worstTaskMs)} ms; the observer reports tasks >= 50 ms); `
      + `W2 SIGNAL burst 100 REACT x 2 ops from ${burst.length} accounts (${w2Pulls.length} pulls): long tasks > ${LONG_TASK_MS} ms ${w2.longTasks} (longest ${Math.round(w2.worstTaskMs)} ms); control 120 ms block seen: ${control}; FINDING: ${finding}`;
    recordCheck({
      row: 'dal', name: `no-longtask-during-writes-${kind}`, measured,
      threshold: `0 long tasks > ${LONG_TASK_MS} ms on the UI thread while applying a 200-row log page and a SIGNAL burst (${kind})`,
      status: w1.longTasks === 0 && w2.longTasks === 0 ? 'pass' : 'fail', tier: 'playwright',
    });
    console.log(`[okr dal] ${measured}`);
    expect(w1.longTasks, 'long tasks during the 200-row log page').toBe(0);
    expect(w2.longTasks, 'long tasks during the SIGNAL burst').toBe(0);
  } finally {
    for (const r of reactors) r.close();
    for (const s of senders) s.close();
    owner.close();
    await closeClient();
    await bridge?.close();
  }
}

const live = liveEnv();

test.describe('live OKR 5: no long task on the UI thread while the DAL writes', () => {
  test.skip(!live, LIVE_SKIP);

  test('web (IndexedDB): a log page of 200 rows and a SIGNAL burst, 0 long tasks > 50 ms', async () => {
    test.setTimeout(180_000);
    await measureDal('web', live!);
  });

  test('desktop (SQLite): a log page of 200 rows and a SIGNAL burst, 0 long tasks > 50 ms in the renderer', async () => {
    test.setTimeout(210_000);
    test.skip(process.env.DAL_DESKTOP === '0' || !fs.existsSync('.vite/build/main.cjs'), 'no desktop build (.vite/build/main.cjs) or DAL_DESKTOP=0');
    await measureDal('desktop', live!);
  });
});
