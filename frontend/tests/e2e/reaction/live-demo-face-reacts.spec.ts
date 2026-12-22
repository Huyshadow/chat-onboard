import { spawn, type ChildProcess } from 'node:child_process';
import { chromium, expect, test, type Browser, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { startWebServer } from '../../../scripts/web/server';
import { observedPageUrl, signInWeb, webOptions } from '../../helpers/web-accounts';
import { launchApp, signInDesktop } from '../helpers';
import { webClientDir } from './okr-b';
import { addUsers, chipOf, LIVE_SKIP, liveEnv, messageWith, openBar, pause, runId } from './live';

// A short demo of two photo reacts from the server catalogue, LOL and Serious (the last row of the panel): the desktop app on the left,
// the browser on the right. Each is long-pressed once (effect + activate), after its hover clip plays in the panel.
//   DEMO_VIDEO=~/Downloads/Face_Reacts_Demo.mov bash scripts/test-live.sh ui tests/e2e/reaction/live-demo-face-reacts.spec.ts
//   DEMO_VIDEO=0 ... runs it without recording

const PAUSE_MS = Number(process.env.DEMO_PAUSE_MS ?? 700);
const TYPE_MS = Number(process.env.DEMO_TYPE_MS ?? 20);
const HOLD_MS = 1000;
const VIDEO = process.env.DEMO_VIDEO === '0' ? null : (process.env.DEMO_VIDEO ?? `${process.env.HOME}/Downloads/Face_Reacts_Demo.mov`);

// Both windows count as active, as in live-demo-video.spec.ts: each stands for a different person at their own screen.
const BOTH_ACTIVE = () => {
  document.hasFocus = () => true;
  Object.defineProperty(document, 'visibilityState', { get: () => 'visible' });
  Object.defineProperty(document, 'hidden', { get: () => false });
};

const LINES: { from: 'huy' | 'quy'; text: string }[] = [
  { from: 'huy', text: 'Ê, server mới có react mặt anh em mình rồi đó 😎' },
  { from: 'quy', text: 'Thiệt hả, thả thử coi' },
  { from: 'huy', text: 'Mở bảng đầy đủ, hàng cuối cùng nha' },
  { from: 'quy', text: 'Thấy rồi, mặt ai mà nghiêm túc dữ 🤣' },
];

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

async function chipCounts(msg: Locator): Promise<Record<string, number>> {
  const chip = chipOf(msg);
  if ((await chip.count()) === 0) return {};
  const words = ((await chip.getAttribute('aria-label', { timeout: 5_000 })) ?? '').replace(/^Reactions: /, '').replace(/, sending$/, '');
  return Object.fromEntries(words.split(', ').map((part) => /^(.+) (\d+)$/.exec(part)).filter((m) => m !== null).map((m) => [m[1]!.toLowerCase(), Number(m[2])]));
}

test.describe('demo: LOL and Serious photo reacts, desktop and web', () => {
  const env = liveEnv();
  test.skip(!env, LIVE_SKIP);

  let app: ElectronApplication | undefined;
  let browser: Browser | undefined;
  let closeBridge: (() => Promise<void>) | undefined;
  let recording: { stop(): Promise<void> } | undefined;
  test.afterAll(async () => {
    await recording?.stop();
    await browser?.close();
    await closeBridge?.();
    await app?.close().catch(() => undefined);
  });

  test('Quý long-presses LOL, Huy long-presses Serious', async () => {
    test.setTimeout(6 * 60_000);
    const run = runId().slice(0, 4);
    const huy = `huy-${run}`;
    const quy = `quy-${run}`;
    addUsers(env!, [huy, quy], { [huy]: 'Huy', [quy]: 'Quý' });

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

    const bridge = await startWebServer(webOptions(env!.server, webClientDir()));
    closeBridge = () => bridge.close();
    browser = await chromium.launch({ headless: false, args: [`--window-position=${frame.x + frame.half},${frame.y}`, `--window-size=${frame.half},${frame.height}`] });
    const context = await browser.newContext({ viewport: null });
    await context.addInitScript(BOTH_ACTIVE);
    const web = await context.newPage();
    await web.goto(observedPageUrl(bridge.url));

    await signInDesktop(pc, huy, 45_000);
    await signInWeb(web, quy, env!.password);
    await expect(pc.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
    await expect(web.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
    async function type(page: Page, body: string) {
      const box = page.getByLabel('Message', { exact: true });
      await box.click();
      await box.pressSequentially(body, { delay: TYPE_MS });
      await box.press('Enter');
    }
    async function line(n: number) {
      const { from, text } = LINES[n]!;
      await type(from === 'huy' ? pc : web, text);
      for (const p of [pc, web]) await expect(messageWith(p, text)).toBeVisible({ timeout: 20_000 });
      await pause(PAUSE_MS / 2);
    }
    const want = new Map<string, Record<string, number>>();
    /** One tap or long press on a react from the full panel. */
    async function react(page: Page, body: string, label: string, hold = false) {
      const msg = messageWith(page, body);
      await openBar(page, msg);
      await pause(PAUSE_MS / 3);
      const menu = page.getByRole('menu', { name: 'Pick a reaction' });
      await menu.getByRole('button', { name: 'More reacts' }).click();
      await pause(300);
      const item = menu.getByRole('menuitem', { name: label, exact: true });
      await menu.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).filter((a) => a.effect?.getComputedTiming().endTime !== Infinity).map((a) => a.finished)));
      await item.scrollIntoViewIfNeeded();
      const box = (await item.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 12 });
      await pause(600); // the hover clip plays
      if (hold) {
        await page.mouse.down();
        await pause(HOLD_MS);
        await page.mouse.up();
      } else {
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      }
      await page.keyboard.press('Escape');
      const counts = want.get(body) ?? {};
      counts[label.toLowerCase()] = (counts[label.toLowerCase()] ?? 0) + 1;
      want.set(body, counts);
      for (const p of [pc, web]) await expect.poll(() => chipCounts(messageWith(p, body)), { timeout: 25_000, message: `counts on "${body}"` }).toEqual(counts);
      await pause(900); // the play on the other screen finishes
    }

    await pc.getByRole('button', { name: 'New chat' }).click();
    const dialog = pc.getByRole('dialog', { name: 'New conversation' });
    await dialog.getByRole('searchbox', { name: 'Find people' }).pressSequentially(quy, { delay: TYPE_MS * 2 });
    await dialog.getByRole('button', { name: new RegExp(quy, 'i') }).click();
    await expect(dialog).toBeHidden();
    await type(pc, LINES[0]!.text);
    await web.getByRole('button', { name: new RegExp(LINES[0]!.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).first().click();
    await expect(messageWith(web, LINES[0]!.text)).toBeVisible({ timeout: 20_000 });
    for (let n = 1; n < LINES.length; n++) await line(n);

    // The video is ~15 s: it starts once the chat is on both screens and shows only the two reacts.
    if (VIDEO) recording = record(VIDEO);
    await pause(400);

    // One long press each: Quý sends LOL on Huy's message, Huy sends Serious on Quý's.
    await react(web, LINES[2]!.text, 'LOL', true);
    await react(pc, LINES[3]!.text, 'Serious', true);
    await pause(3000); // the last long press plays to the end
  });
});
