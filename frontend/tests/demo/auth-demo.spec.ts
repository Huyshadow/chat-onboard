import { execFileSync } from 'node:child_process';
import { chromium, expect, test, type Browser, type ElectronApplication, type Page } from '@playwright/test';
import { launchApp } from '../e2e/helpers';
import { signInWeb } from '../helpers/web-accounts';

// The side-by-side demo (spec section 7, plus the rate limit). PC = Electron on the left half of the screen,
// browser on the right half, both against the stack `./run.sh` started. Every step puts its title on both windows,
// acts, asserts, then waits DEMO_PAUSE_MS so the audience can read what happened.
const PAUSE_MS = Number(process.env.DEMO_PAUSE_MS ?? 3000);
const PASSWORD = process.env.DEMO_PASSWORD ?? process.env.DESKFLOW_WEB_E2E_PASSWORD ?? '';
const CHAT_BIN = process.env.DEMO_CHAT_BIN ?? '';
const WEB_URL = process.env.DEMO_WEB_URL ?? 'http://127.0.0.1:4173';
// The stack `./run.sh` starts; DEMO_CHAT_SERVER and DEMO_AUTH_URL point the app at another one.
const LIVE = { chatServer: process.env.DEMO_CHAT_SERVER ?? '127.0.0.1:7001,127.0.0.1:7002', authUrl: process.env.DEMO_AUTH_URL ?? 'http://127.0.0.1:8100' };

const INVALID = 'Invalid account name or password';
const ENDED = 'Your session ended, please sign in again';
const RATE_LIMITED = 'Too many attempts, try again in a minute';

const operator = (...args: string[]) => execFileSync(CHAT_BIN, ['user', ...args], { env: process.env, encoding: 'utf8' });

/** A caption fixed to the bottom of a window and a name tag at its top, so a viewer knows who is who and what is happening. */
async function caption(page: Page, who: string, text: string) {
  await page.evaluate(([name, line]) => {
    const make = (id: string, css: Record<string, string>) => {
      let el = document.getElementById(id);
      if (!el) {
        el = document.createElement('div');
        el.id = id;
        el.setAttribute('aria-hidden', 'true');
        Object.assign(el.style, { position: 'fixed', zIndex: '2147483647', pointerEvents: 'none', fontFamily: 'Inter, system-ui, sans-serif', ...css });
        document.body.append(el);
      }
      return el;
    };
    make('demo-tag', { top: '10px', right: '12px', padding: '6px 12px', borderRadius: '999px', background: '#0068FF', color: '#FFFFFF', font: '600 13px Inter, system-ui, sans-serif' }).textContent = name!;
    make('demo-caption', { left: '12px', right: '12px', bottom: '12px', padding: '14px 18px', borderRadius: '14px', background: 'rgba(23,23,26,0.92)', color: '#FFFFFF', font: '600 16px Inter, system-ui, sans-serif', textAlign: 'center' }).textContent = line!;
  }, [who, text]);
}

test.describe('auth demo: Electron and browser side by side', () => {
  test.skip(!PASSWORD || !CHAT_BIN, 'run it through `pnpm demo:auth` (it passes DEMO_PASSWORD and DEMO_CHAT_BIN)');

  let app: ElectronApplication | undefined;
  let browser: Browser | undefined;

  // A failed run must never leave bob disabled for the next one.
  test.afterAll(async () => {
    try { operator('enable', 'bob'); } catch { /* the account service or database is gone: nothing to restore */ }
    await browser?.close();
    await app?.close();
  });

  test('wrong password, two devices, reload, sign out, disable and enable, restart, rate limit', async () => {
    operator('enable', 'bob');

    // PC (Electron) on the left half of the primary display, browser on the right half.
    const desktop = await launchApp({ live: LIVE });
    app = desktop.app;
    let pc = desktop.page;
    const frame = await app.evaluate(({ BrowserWindow, screen }) => {
      const area = screen.getPrimaryDisplay().workArea;
      const half = Math.floor(area.width / 2);
      BrowserWindow.getAllWindows()[0]!.setBounds({ x: area.x, y: area.y, width: half, height: area.height });
      return { x: area.x, y: area.y, half, height: area.height };
    });
    browser = await chromium.launch({ headless: false, args: [`--window-position=${frame.x + frame.half},${frame.y}`, `--window-size=${frame.half},${frame.height}`] });
    const web = await (await browser.newContext({ viewport: null })).newPage();
    await web.goto(WEB_URL);

    const tag = { pc: 'PC · Electron', web: 'Browser' };
    let n = 0;
    async function step(title: string, run: () => Promise<void>) {
      n++;
      await test.step(`${n}. ${title}`, async () => {
        await caption(pc, tag.pc, `${n}. ${title}`);
        await caption(web, tag.web, `${n}. ${title}`);
        await run();
        await pc.waitForTimeout(PAUSE_MS);
      });
    }
    const suffix = Date.now();
    const a = `demo-${suffix}-a`;
    const b = `demo-${suffix}-b`;
    const c = `demo-${suffix}-c`;
    const pcMessage = (text: string) => pc.getByTestId('chat-message').filter({ hasText: text });
    const webMessage = (text: string) => web.getByTestId('web-message').filter({ hasText: text });
    const pcSend = async (text: string) => { const box = pc.getByLabel('Message', { exact: true }); await box.fill(text); await box.press('Enter'); };
    const webSend = async (text: string) => { const box = web.getByLabel('Message', { exact: true }); await box.fill(text); await box.press('Enter'); };
    const pcOnline = () => expect(pc.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 20_000 });
    const webOnline = () => expect(web.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 20_000 });
    const openConversation = async () => {
      // Electron titles a direct conversation after the other person; the browser still says "Conversation 1".
      await pc.getByRole('button', { name: /^(Conversation 1|Bob|Alice)\b/ }).click();
      await web.getByRole('button', { name: 'Conversation 1', exact: true }).click();
    };

    await step('Browser: a wrong password is refused', async () => {
      await signInWeb(web, 'bob', `${PASSWORD}-wrong`);
      await expect(web.getByRole('alert')).toHaveText(INVALID);
    });

    await step('PC signs in as alice, browser signs in as bob', async () => {
      await pc.getByLabel('Account name').fill('alice');
      await pc.getByLabel('Password', { exact: true }).fill(PASSWORD);
      await pc.getByRole('button', { name: 'Sign in', exact: true }).click();
      await signInWeb(web, 'bob', PASSWORD);
      await Promise.all([pcOnline(), webOnline()]);
      await openConversation();
    });

    await step('alice sends, bob sees it; bob replies, alice sees it', async () => {
      await pcSend(a);
      await expect(webMessage(a)).toHaveCount(1);
      await webSend(b);
      await expect(pcMessage(b)).toHaveCount(1);
    });

    await step('Browser reloads: bob is still signed in and the history is there', async () => {
      await web.reload();
      await expect(web.getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0);
      await webOnline();
      await web.getByRole('button', { name: 'Conversation 1', exact: true }).click();
      await expect(webMessage(a)).toHaveCount(1);
      await expect(webMessage(b)).toHaveCount(1);
    });

    await step('Browser signs out; the PC stays online and keeps chatting', async () => {
      await web.getByRole('button', { name: 'Sign out', exact: true }).click();
      await expect(web.getByLabel('Account name')).toBeVisible();
      await expect(pc.getByTestId('chat-status')).toHaveAttribute('data-state', 'online');
      await pcSend(c);
      await expect(pcMessage(c)).toHaveCount(1);
    });

    await step('Browser signs back in as bob: the message sent while he was out is there', async () => {
      await signInWeb(web, 'bob', PASSWORD);
      await webOnline();
      await web.getByRole('button', { name: 'Conversation 1', exact: true }).click();
      await expect(webMessage(c)).toHaveCount(1);
    });

    await step('Operator disables bob: his browser is signed out within seconds', async () => {
      operator('disable', 'bob');
      await expect(web.getByRole('status').filter({ hasText: ENDED })).toBeVisible({ timeout: 3000 });
      await signInWeb(web, 'bob', PASSWORD);
      await expect(web.getByRole('alert')).toHaveText(INVALID);
    });

    await step('Operator enables bob: he can sign in again', async () => {
      operator('enable', 'bob');
      await signInWeb(web, 'bob', PASSWORD);
      await webOnline();
    });

    await step('PC signs out; relaunching the app shows the login form (the stored token is gone)', async () => {
      // On the half-width window an open thread fills the screen; Sign out lives on the conversation list.
      const back = pc.getByRole('button', { name: 'Back to conversations' });
      if (await back.isVisible()) await back.click();
      await pc.getByRole('button', { name: 'Sign out' }).first().click();
      await expect(pc.getByLabel('Account name')).toBeVisible();
      await pc.waitForTimeout(1000); // the app finishes telling the account service before anyone quits it
      const userDataDir = desktop.userDataDir;
      await app!.close();
      const reopened = await launchApp({ userDataDir, live: LIVE });
      app = reopened.app;
      pc = reopened.page;
      await app.evaluate(({ BrowserWindow }, bounds) => BrowserWindow.getAllWindows()[0]!.setBounds(bounds), { x: frame.x, y: frame.y, width: frame.half, height: frame.height });
      await caption(pc, tag.pc, `${n}. PC signs out; relaunching the app shows the login form (the stored token is gone)`);
      await expect(pc.getByLabel('Account name')).toBeVisible();
    });

    await step('Too many wrong passwords are slowed down', async () => {
      await web.getByRole('button', { name: 'Sign out', exact: true }).click();
      await expect(web.getByLabel('Account name')).toBeVisible();
      // Six wrong attempts for one account name in a minute: the sixth is refused for a while (an unknown name counts too).
      for (let attempt = 0; attempt < 8; attempt++) {
        await signInWeb(web, 'mallory', 'not-the-password');
        const alert = web.getByRole('alert');
        await expect(alert).toBeVisible();
        if ((await alert.textContent()) === RATE_LIMITED) break;
      }
      await expect(web.getByRole('alert')).toHaveText(RATE_LIMITED);
    });
  });
});
