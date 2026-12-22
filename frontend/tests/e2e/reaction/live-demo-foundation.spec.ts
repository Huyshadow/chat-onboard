import { spawn, type ChildProcess } from 'node:child_process';
import { chromium, expect, test, type Browser, type BrowserContext, type ElectronApplication, type Page, type Route } from '@playwright/test';
import { startWebServer } from '../../../scripts/web/server';
import { parseServerList } from '../../../scripts/web/relay';
import { observedPageUrl, signInWeb, webOptions } from '../../helpers/web-accounts';
import { launchApp, signInDesktop } from '../helpers';
import { webClientDir } from './okr-b';
import { addUsers, LIVE_SKIP, liveEnv, messageWith, pause, runId } from './live';
import { startGate, type Gate } from './live-o2o';

// A ~15 s clip of the chat foundation for the deck (02 · Foundation: Chat App): the desktop app on the left, the browser on the right.
//   send   receive   Lan goes offline (Minh keeps sending, Lan writes one)   back online: both sides sync
// The chat is opened before the recording starts, so the clip shows only those four steps.
//   DEMO_VIDEO=~/Downloads/Foundation_Chat_Demo.mov bash scripts/test-live.sh ui tests/e2e/reaction/live-demo-foundation.spec.ts
//   DEMO_VIDEO=0 ... runs it without recording

const PAUSE_MS = Number(process.env.DEMO_PAUSE_MS ?? 1400);
const TYPE_MS = Number(process.env.DEMO_TYPE_MS ?? 35);
const VIDEO = process.env.DEMO_VIDEO === '0' ? null : (process.env.DEMO_VIDEO ?? `${process.env.HOME}/Downloads/Foundation_Chat_Demo.mov`);

// Both windows count as active, as in live-demo-video.spec.ts: each stands for a different person at their own screen.
const BOTH_ACTIVE = () => {
  document.hasFocus = () => true;
  Object.defineProperty(document, 'visibilityState', { get: () => 'visible' });
  Object.defineProperty(document, 'hidden', { get: () => false });
};
/** The web client's HTTP calls to the core (through the bridge): blocked while Lan is offline, as live-demo-video.spec.ts does. */
const HTTP_TO_CORE = /\/api\/(difference|history|reacts|media)/;

const LINES = {
  open: 'Lan ơi 👋',
  send: 'Tối nay đi ăn lẩu hông?',
  reply: 'Đi chứ, mấy giờ dzậy 😋',
  offline1: '7h nha, tui qua đón',
  offline2: 'Nhớ mang áo khoác 🧥',
  offlineLan: 'Wifi rớt mà vẫn nhắn nè',
};

/** Starts `screencapture` on the whole screen; stop() ends it and waits for the file. */
function record(path: string): { stop(): Promise<void> } {
  const proc: ChildProcess = spawn('screencapture', ['-v', '-x', '-k', '-C', path], { stdio: 'ignore' });
  return {
    stop: () => new Promise<void>((resolve) => {
      if (proc.exitCode !== null) { resolve(); return; }
      proc.once('exit', () => resolve());
      proc.kill('SIGINT');
    }),
  };
}

test.describe('demo: send, receive, offline and sync, desktop and web', () => {
  const env = liveEnv();
  test.skip(!env, LIVE_SKIP);

  let app: ElectronApplication | undefined;
  let browser: Browser | undefined;
  let closeBridge: (() => Promise<void>) | undefined;
  let gate: Gate | undefined;
  let recording: { stop(): Promise<void> } | undefined;
  test.afterAll(async () => {
    await recording?.stop();
    await browser?.close();
    await closeBridge?.();
    await gate?.close();
    await app?.close().catch(() => undefined);
  });

  test('Minh sends, Lan replies, Lan goes offline and comes back in sync', async () => {
    test.setTimeout(6 * 60_000);
    const run = runId().slice(0, 4);
    const minh = `minh-${run}`;
    const lan = `lan-${run}`;
    addUsers(env!, [minh, lan], { [minh]: 'Minh', [lan]: 'Lan' });

    const desktop = await launchApp({ live: { chatServer: env!.server.replace(/^localhost/, '127.0.0.1'), authUrl: env!.authUrl } });
    app = desktop.app;
    const frame = await app.evaluate(({ BrowserWindow, screen }) => {
      const area = screen.getPrimaryDisplay().workArea;
      const half = Math.floor(area.width / 2);
      BrowserWindow.getAllWindows()[0]!.setBounds({ x: area.x, y: area.y, width: half, height: area.height });
      return { x: area.x, y: area.y, half, height: area.height };
    });
    await app.context().addInitScript(BOTH_ACTIVE);
    const pc = desktop.page;
    await pc.reload();
    await pc.waitForLoadState('domcontentloaded');

    // Lan's chat socket goes through a gate so she can go offline.
    gate = await startGate(env!.server);
    const bridge = await startWebServer({ ...webOptions(env!.server, webClientDir()), chatServers: parseServerList(gate.address) });
    closeBridge = () => bridge.close();
    browser = await chromium.launch({ headless: false, args: [`--window-position=${frame.x + frame.half},${frame.y}`, `--window-size=${frame.half},${frame.height}`] });
    const context: BrowserContext = await browser.newContext({ viewport: null });
    await context.addInitScript(BOTH_ACTIVE);
    const web = await context.newPage();
    await web.goto(observedPageUrl(bridge.url));

    await signInDesktop(pc, minh, 45_000);
    await signInWeb(web, lan, env!.password);
    await expect(pc.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
    const status = web.getByTestId('web-status');
    await expect(status).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
    async function type(page: Page, body: string) {
      const box = page.getByLabel('Message', { exact: true });
      await box.click();
      await box.pressSequentially(body, { delay: TYPE_MS });
      await box.press('Enter');
    }

    // Before the recording: the chat is open on both screens.
    await pc.getByRole('button', { name: 'New chat' }).click();
    const dialog = pc.getByRole('dialog', { name: 'New conversation' });
    await dialog.getByRole('searchbox', { name: 'Find people' }).fill(lan);
    await dialog.getByRole('button', { name: new RegExp(lan, 'i') }).click();
    await expect(dialog).toBeHidden();
    await type(pc, LINES.open);
    await web.getByRole('button', { name: new RegExp(LINES.open) }).first().click();
    await expect(messageWith(web, LINES.open)).toBeVisible({ timeout: 20_000 });

    // Both windows above anything else on the screen while it records.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setAlwaysOnTop(true, 'screen-saver'));
    await web.bringToFront();
    spawn('osascript', ['-e', 'tell application "Google Chrome for Testing" to activate']);
    await pause(800);
    if (VIDEO) recording = record(VIDEO);
    await pause(600);

    // 1-2. Send and receive: Minh sends from the desktop app, Lan replies from the browser.
    await type(pc, LINES.send);
    await expect(messageWith(web, LINES.send)).toBeVisible({ timeout: 20_000 });
    await pause(PAUSE_MS);
    await type(web, LINES.reply);
    await expect(messageWith(pc, LINES.reply)).toBeVisible({ timeout: 20_000 });
    await pause(PAUSE_MS);

    // 3. Lan goes offline: Minh's two messages don't reach her, hers waits to be sent.
    const block = async (route: Route) => { await route.abort('internetdisconnected'); };
    gate.cut();
    await context.route(HTTP_TO_CORE, block);
    await expect(status).not.toHaveAttribute('data-state', 'online', { timeout: 30_000 });
    await pause(PAUSE_MS / 2);
    await type(pc, LINES.offline1);
    await type(pc, LINES.offline2);
    await type(web, LINES.offlineLan);
    await expect(messageWith(web, LINES.offlineLan)).toBeVisible();
    await pause(PAUSE_MS);
    await expect(messageWith(web, LINES.offline1)).toHaveCount(0);
    await expect(messageWith(pc, LINES.offlineLan)).toHaveCount(0);

    // 4. Back online: Lan gets the two she missed, Minh gets hers.
    await context.unroute(HTTP_TO_CORE, block);
    gate.restore();
    await expect(status).toHaveAttribute('data-state', 'online', { timeout: 60_000 });
    for (const body of [LINES.offline1, LINES.offline2]) await expect(messageWith(web, body)).toBeVisible({ timeout: 30_000 });
    await expect(messageWith(pc, LINES.offlineLan)).toBeVisible({ timeout: 30_000 });
    await pause(PAUSE_MS * 2);

    await recording?.stop();
    recording = undefined;
  });
});
