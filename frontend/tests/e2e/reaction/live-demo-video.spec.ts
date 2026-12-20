import { spawn, type ChildProcess } from 'node:child_process';
import { chromium, expect, test, type Browser, type BrowserContext, type ElectronApplication, type Locator, type Page, type Route } from '@playwright/test';
import { SEEDED_REACTS } from '../../../src/shared/domain/chat-domain';
import { startWebServer } from '../../../scripts/web/server';
import { parseServerList } from '../../../scripts/web/relay';
import { observedPageUrl, signInWeb, webOptions } from '../../helpers/web-accounts';
import { launchApp, signInDesktop } from '../helpers';
import { webClientDir } from './okr-b';
import { addUsers, barStill, chipOf, LIVE_SKIP, liveEnv, messageWith, openBar, pause, runId } from './live';
import { startGate, type Gate } from './live-o2o';

// The product demo video, recorded ahead as a fallback for the live demo: the desktop app on the left half of the screen, the browser
// on the right, in six chapters numbered as on the slide (03 · Product Demo):
//   1 send and receive   2 sent, then seen   3 animated reacts   4 rapid taps   5 a second device of the same account   6 offline, then online
// Each chapter checks what it shows (the other screen got it, the counts agree), so a broken take fails instead of being kept.
//   pnpm demo:video                           records the screen to ~/Downloads/Product_Demo_PC_Web.mov (DEMO_VIDEO=<path> elsewhere)
//   DEMO_VIDEO=0 pnpm demo:video              runs it without recording
//   DEMO_FAST=1 DEMO_VIDEO=0 pnpm demo:video  as fast as it goes (the check only)
// Both windows count as active (focused), as in live-demo-chat.spec.ts: each stands for a different person at their own screen.
// The chat is one 40-message love story (Minh has a crush on Lan, they set a date, he confesses at the end), as in live-demo-chat.spec.ts;
// the six chapters happen inside it. By default the screens show only the chat app: DEMO_OVERLAY=1 adds the subtitles, the chapter cards
// and the red rings.

const FAST = process.env.DEMO_FAST === '1';
const PAUSE_MS = Number(process.env.DEMO_PAUSE_MS ?? (FAST ? 0 : 1200));
const TYPE_MS = Number(process.env.DEMO_TYPE_MS ?? (FAST ? 0 : 35));
const HOLD_MS = 1500;
const OVERLAY = process.env.DEMO_OVERLAY === '1';
const VIDEO = process.env.DEMO_VIDEO === '0' ? null : (process.env.DEMO_VIDEO ?? `${process.env.HOME}/Downloads/Product_Demo_PC_Web.mov`);

// Visible too: macOS reports a covered Chromium window as hidden, and the web client marks a chat read only while the page is visible.
const BOTH_ACTIVE = () => {
  document.hasFocus = () => true;
  Object.defineProperty(document, 'visibilityState', { get: () => 'visible' });
  Object.defineProperty(document, 'hidden', { get: () => false });
};
/** The web client's HTTP calls to the core (through the bridge): blocked while Lan is offline, as live-o2o.ts does. */
const HTTP_TO_CORE = /\/api\/(difference|history|reacts|media)/;

/** The subtitle bar at the bottom of a window: who sits at this screen, and what is happening now. `alert` turns it red. */
async function subtitle(page: Page, who: string, text: string, alert = false) {
  if (!OVERLAY) return;
  await page.evaluate(([name, line, red]) => {
    let el = document.getElementById('demo-sub');
    if (!el) {
      el = document.createElement('div');
      el.id = 'demo-sub';
      el.setAttribute('aria-hidden', 'true');
      Object.assign(el.style, {
        position: 'fixed', zIndex: '2147483646', pointerEvents: 'none', bottom: '78px', left: '50%', transform: 'translateX(-50%)',
        width: 'max-content', maxWidth: 'calc(100% - 32px)', padding: '10px 18px', borderRadius: '14px', color: '#FFFFFF', textAlign: 'center',
        font: '600 19px/1.35 Inter, system-ui, sans-serif', boxShadow: '0 6px 24px rgba(0,0,0,0.25)',
      });
      document.body.append(el);
    }
    el.style.background = red ? 'rgba(220,38,38,0.95)' : 'rgba(15,23,42,0.9)';
    const tag = document.createElement('div');
    Object.assign(tag.style, { font: '700 13px Inter, system-ui, sans-serif', opacity: '0.75', letterSpacing: '0.04em', textTransform: 'uppercase', marginBottom: '2px' });
    tag.textContent = name!;
    const body = document.createElement('div');
    body.textContent = line!;
    el.replaceChildren(tag, body);
  }, [who, text, alert] as const);
}

/** A full-window title card for a chapter (its number as on the slide, a title, what to watch); `ms` later it goes away. */
async function card(page: Page, num: string, title: string, hint: string, ms: number) {
  if (!OVERLAY) return async () => { await pause(ms / 2); };
  await page.evaluate(([n, t, h]) => {
    const el = document.createElement('div');
    el.id = 'demo-card';
    el.setAttribute('aria-hidden', 'true');
    Object.assign(el.style, {
      position: 'fixed', inset: '0', zIndex: '2147483647', pointerEvents: 'none', display: 'flex', flexDirection: 'column', alignItems: 'center',
      justifyContent: 'center', gap: '14px', padding: '24px', textAlign: 'center', background: 'rgba(239,246,255,0.96)', color: '#1E3A8A',
      font: '500 20px/1.4 Inter, system-ui, sans-serif',
    });
    const badge = document.createElement('div');
    Object.assign(badge.style, { width: '76px', height: '76px', borderRadius: '50%', background: '#2563EB', color: '#FFFFFF', display: 'flex', alignItems: 'center', justifyContent: 'center', font: '800 38px Inter, system-ui, sans-serif' });
    badge.textContent = n!;
    const head = document.createElement('div');
    Object.assign(head.style, { font: '800 34px/1.2 Inter, system-ui, sans-serif' });
    head.textContent = t!;
    const sub = document.createElement('div');
    Object.assign(sub.style, { color: '#475569', maxWidth: '520px' });
    sub.textContent = h!;
    el.append(badge, head, sub);
    document.body.append(el);
  }, [num, title, hint]);
  return async () => { await pause(ms); await page.evaluate(() => document.getElementById('demo-card')?.remove()); };
}

/** Rings a small thing (a tick, a chip, the status) in red with a label beside it, for `ms`. */
async function spotlight(target: Locator, label: string, ms = 3500) {
  if (!OVERLAY) return;
  await target.evaluate((el, [text, hold]) => {
    const r = el.getBoundingClientRect();
    const ring = document.createElement('div');
    Object.assign(ring.style, {
      position: 'fixed', zIndex: '2147483645', pointerEvents: 'none', left: `${r.left - 6}px`, top: `${r.top - 6}px`, width: `${r.width + 12}px`,
      height: `${r.height + 12}px`, border: '3px solid #EF4444', borderRadius: '12px', boxShadow: '0 0 0 4px rgba(239,68,68,0.25)',
    });
    const tag = document.createElement('div');
    tag.textContent = text as string;
    const right = r.left > window.innerWidth / 2;
    Object.assign(tag.style, {
      position: 'fixed', zIndex: '2147483645', pointerEvents: 'none', top: `${Math.max(8, r.top - 44)}px`, padding: '5px 12px', borderRadius: '999px',
      background: '#EF4444', color: '#FFFFFF', font: '700 16px Inter, system-ui, sans-serif', whiteSpace: 'nowrap',
      ...(right ? { right: `${Math.max(8, window.innerWidth - r.right - 6)}px` } : { left: `${Math.max(8, r.left - 6)}px` }),
    });
    document.body.append(ring, tag);
    setTimeout(() => { ring.remove(); tag.remove(); }, hold as number);
  }, [label, ms] as const).catch(() => undefined);
}

type Who = 'minh' | 'lan';
// Minh crush Lan, hai đứa hẹn đi chơi rồi Minh tỏ tình (giọng Gen Z). Bodies are unique: a row is found by its exact text.
// Numbered from 1 as `line(n)` sends them; the comments mark where each chapter starts.
const SCRIPT: { from: Who; text: string }[] = [
  // 1. send and receive
  { from: 'minh', text: 'Ê Lan, hôm qua về tới nhà chưa đó 👀' },
  // 2. sent, then seen
  { from: 'lan', text: 'Tới gòi nè, sao dzậy, nhớ tui hả 😏' },
  { from: 'minh', text: 'Ủa sao biết hay dzậy 😳' },
  { from: 'lan', text: 'Đùa thôi mà, ông nhắn trước nên tui đoán đại' },
  { from: 'minh', text: 'Thì... cũng có nhớ xíu xiu 🥺' },
  { from: 'lan', text: 'Xíu xiu là bao nhiêu, khai thật đi 🤨' },
  { from: 'minh', text: 'Nhiều tới mức mất ngủ luôn á, real' },
  { from: 'lan', text: 'U là trời, sến dữ dzậy 🫣' },
  // 3. animated reacts
  { from: 'minh', text: 'Sến nhưng mà thật lòng nha' },
  { from: 'lan', text: 'Ok tui ghi nhận, cho 10 điểm thả thính' },
  { from: 'minh', text: 'Vậy tối thứ Bảy đi coi phim với tui hông?' },
  { from: 'lan', text: 'Phim gì, phim kinh dị là tui khum đi đâu nha' },
  { from: 'minh', text: 'Phim tình cảm, cho hợp không khí 🍿' },
  { from: 'lan', text: 'Okela, chốt kèo 🤙' },
  // 4. rapid taps (on line 14), then the chat goes on
  { from: 'minh', text: 'Tui qua đón bà lúc 7h nha' },
  { from: 'lan', text: 'Mặc đồ gì đây ta, phân vân quá trời' },
  { from: 'minh', text: 'Mặc gì cũng xinh, khỏi lo' },
  { from: 'lan', text: 'Mà khoan, thứ Bảy mẹ tui kêu về quê 😭' },
  { from: 'minh', text: 'Thôi xong, kèo toang thật rồi' },
  { from: 'lan', text: 'Đùa đó, mẹ đổi qua Chủ nhật gòi hihi' },
  { from: 'minh', text: 'Bà làm tui đứng tim luôn á 😤' },
  { from: 'lan', text: 'Ai biểu ông dễ dụ quá chi' },
  // 5. a second device of Minh's (line 23 is sent from it)
  { from: 'minh', text: 'Đang ở công ty nè, lát về tui gọi nha 🛵' },
  { from: 'lan', text: 'Hứa hông lừa nữa, ngoéo tay 🤞' },
  { from: 'minh', text: 'Coi phim xong mình đi ăn gì nè?' },
  { from: 'lan', text: 'Lẩu nấm đi, trời lạnh ăn lẩu là chân ái' },
  { from: 'minh', text: 'Lẩu xong đi dạo hồ, rồi trà sữa full topping 🧋🌙' },
  // 6. Lan offline: Minh sends 28 and 29, Lan writes 30 while offline, 31 once back
  { from: 'minh', text: 'Tui đặt bàn lẩu 7h30 rồi nha' },
  { from: 'minh', text: 'Nhớ mang áo khoác, trời lạnh lắm, đừng để tui lo 🧥' },
  { from: 'lan', text: 'Wifi nhà tui rớt, mà tui cũng mong tới Chủ nhật lắm á 🥰' },
  { from: 'lan', text: 'Có mạng lại gòi, đọc hết rồi nè, ông lo xa ghê 😆' },
  // the end: Minh confesses
  { from: 'minh', text: 'Tại muốn buổi hẹn đầu tiên thật đáng nhớ' },
  { from: 'lan', text: 'Buổi đầu tiên? Vậy là còn buổi sau hả 👀' },
  { from: 'minh', text: 'Nếu bà cho phép thì còn nhiều buổi lắm' },
  { from: 'lan', text: 'Trời ơi tui ngại quá đi 🙈' },
  { from: 'minh', text: 'Nói thiệt nè, tui thích bà lâu rồi đó' },
  { from: 'lan', text: 'Lâu là bao lâu, khai mau' },
  { from: 'minh', text: 'Từ hồi chung nhóm thuyết trình năm ngoái... Vậy làm người yêu tui nha? 🥺' },
  { from: 'lan', text: 'Cho suy nghĩ 3 giây... 1... 2... 3... OK 🥹' },
  { from: 'minh', text: 'Yeahhh!! Hôm nay tui là người hạnh phúc nhất 🥳' },
];
const text = (n: number) => SCRIPT[n - 1]!.text;

/** A react's key from its label or its key: the picker says "Love eyes" where a chip may say the key. */
const KEYS = new Map<string, string>(SEEDED_REACTS.flatMap((r) => [[r.label.toLowerCase(), r.key], [r.key, r.key]]));
const keyOf = (name: string) => KEYS.get(name.toLowerCase()) ?? name.toLowerCase();

/** The chip's counts by react key ("Reactions: Like 2, Heart 1" → { like: 2, heart: 1 }); none while there is no chip. */
async function chipCounts(msg: Locator): Promise<Record<string, number>> {
  const chip = chipOf(msg);
  if ((await chip.count()) === 0) return {};
  const words = ((await chip.getAttribute('aria-label', { timeout: 5_000 })) ?? '').replace(/^Reactions: /, '').replace(/, sending$/, '');
  return Object.fromEntries(words.split(', ').map((part) => /^(.+) (\d+)$/.exec(part)).filter((m) => m !== null).map((m) => [keyOf(m[1]!), Number(m[2])]));
}

/** Starts `screencapture` on the whole screen (clicks shown); stop() ends it and waits for the file to be written. */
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

/** Moves a Chromium window (by one of its pages) to these screen bounds. */
async function placeWindow(page: Page, bounds: { left: number; top: number; width: number; height: number }) {
  const cdp = await page.context().newCDPSession(page);
  const { windowId } = await cdp.send('Browser.getWindowForTarget') as { windowId: number };
  await cdp.send('Browser.setWindowBounds', { windowId, bounds });
  await cdp.detach();
}

test.describe('demo video: the desktop app and the browser side by side, six chapters', () => {
  const env = liveEnv();
  test.skip(!env, LIVE_SKIP);

  let app: ElectronApplication | undefined;
  const browsers: Browser[] = [];
  const closers: (() => Promise<void>)[] = [];
  let gate: Gate | undefined;
  let recording: { stop(): Promise<void> } | undefined;
  test.afterAll(async () => {
    await recording?.stop();
    for (const b of browsers) await b.close();
    for (const close of closers) await close();
    await gate?.close();
    await app?.close().catch(() => undefined);
  });

  test('send, seen, reacts, rapid taps, a second device, offline and back', async () => {
    test.setTimeout(15 * 60_000);
    const run = runId().slice(0, 4);
    const minh = `minh-${run}`;
    const lan = `lan-${run}`;
    // Unique logins keep every run's chat new; the screens show the display names, Minh and Lan.
    addUsers(env!, [minh, lan], { [minh]: 'Minh', [lan]: 'Lan' });

    // Minh: the desktop app on the left half. Lan: Chromium on the right half, its chat socket behind a gate so it can go offline.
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

    gate = await startGate(env!.server);
    const lanBridge = await startWebServer({ ...webOptions(env!.server, webClientDir()), chatServers: parseServerList(gate.address) });
    closers.push(() => lanBridge.close());
    const lanBrowser = await chromium.launch({ headless: false, args: [`--window-position=${frame.x + frame.half},${frame.y}`, `--window-size=${frame.half},${frame.height}`] });
    browsers.push(lanBrowser);
    const lanContext: BrowserContext = await lanBrowser.newContext({ viewport: null });
    await lanContext.addInitScript(BOTH_ACTIVE);
    const web = await lanContext.newPage();
    await web.goto(observedPageUrl(lanBridge.url));

    const WHO_PC = 'PC (app desktop) · Minh';
    const WHO_WEB = 'Web (trình duyệt) · Lan';
    const WHO_TWO = 'Web · Minh, thiết bị thứ 2';
    let two: Page | undefined;
    /** One subtitle per screen: what this person does or sees right now. */
    const sub = async (onPc: string, onWeb: string, onTwo?: string, alertWeb = false) => {
      await subtitle(pc, WHO_PC, onPc);
      await subtitle(web, WHO_WEB, onWeb, alertWeb);
      if (two) await subtitle(two, WHO_TWO, onTwo ?? onPc);
    };
    /** The chapter's card on every screen, then the subtitles. */
    async function chapter(num: string, title: string, hint: string) {
      const shown = [pc, web, ...(two ? [two] : [])];
      const closes = await Promise.all(shown.map((p) => card(p, num, title, hint, FAST ? 0 : 5000)));
      await Promise.all(closes.map((close) => close()));
    }

    await signInDesktop(pc, minh, 45_000);
    await signInWeb(web, lan, env!.password);
    await expect(pc.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
    await expect(web.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
    await sub('Đây là máy của Minh', 'Đây là máy của Lan');

    if (VIDEO) recording = record(VIDEO);
    const intro = await Promise.all([pc, web].map((p) => card(p, '▶', 'Demo chat: PC và Web', 'Bên trái: Minh dùng app desktop. Bên phải: Lan dùng trình duyệt. Hai người chat với nhau qua server thật.', FAST ? 0 : 5000)));
    await Promise.all(intro.map((close) => close()));

    async function type(page: Page, body: string) {
      const box = page.getByLabel('Message', { exact: true });
      await box.click();
      if (TYPE_MS > 0) await box.pressSequentially(body, { delay: TYPE_MS });
      else await box.fill(body);
      await box.press('Enter');
    }
    /** Sends line `n` of SCRIPT and waits until every page in `to` shows it: by default from its writer's screen to every other screen. */
    async function line(n: number, opts: { from?: Page; to?: Page[] } = {}) {
      const from = opts.from ?? (SCRIPT[n - 1]!.from === 'minh' ? pc : web);
      const to = opts.to ?? [pc, web, ...(two ? [two] : [])].filter((p) => p !== from);
      await type(from, text(n));
      for (const p of to) await expect(messageWith(p, text(n))).toBeVisible({ timeout: 20_000 });
      await pause(PAUSE_MS / 2);
    }
    async function lines(first: number, last: number) {
      for (let n = first; n <= last; n++) await line(n);
    }
    // What each message's chip should read: every tap or long press is one more of its react.
    const want = new Map<string, Record<string, number>>();
    const counted = (body: string, label: string, times = 1) => {
      const counts = want.get(body) ?? {};
      counts[keyOf(label)] = (counts[keyOf(label)] ?? 0) + times;
      want.set(body, counts);
    };
    /** One tap (or a long press) on a react: from the bar, or from the full panel when it is not one of the bar's six. */
    async function react(page: Page, body: string, label: string, opts: { hold?: boolean; panel?: boolean } = {}) {
      const msg = messageWith(page, body);
      await openBar(page, msg);
      await pause(PAUSE_MS / 3);
      const menu = page.getByRole('menu', { name: 'Pick a reaction' });
      if (opts.panel) {
        await menu.getByRole('button', { name: 'More reacts' }).click();
        await pause(PAUSE_MS / 2);
      }
      const item = menu.getByRole('menuitem', { name: label, exact: true });
      if (opts.hold) {
        await menu.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).filter((a) => a.effect?.getComputedTiming().endTime !== Infinity).map((a) => a.finished)));
        await item.scrollIntoViewIfNeeded();
        const box = (await item.boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await pause(HOLD_MS);
        await page.mouse.up();
      } else {
        await item.click();
      }
      await page.keyboard.press('Escape');
      counted(body, label);
      await pause(PAUSE_MS / 2);
    }
    /** Every page in `pages` shows the counts tapped so far on this message. */
    async function agree(body: string, pages: Page[]) {
      for (const p of pages) await expect.poll(() => chipCounts(messageWith(p, body)), { timeout: 25_000, message: `counts on "${body}"` }).toEqual(want.get(body) ?? {});
    }
    const escape = (body: string) => new RegExp(body.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

    // ---- 1. Gửi và nhận tin nhắn ----
    await test.step('1. Gửi và nhận tin nhắn', async () => {
      await chapter('1', 'Gửi và nhận tin nhắn', 'Minh gửi tin từ app desktop, Lan nhận ngay trên trình duyệt.');
      await sub('Minh bấm "New chat" và chọn Lan', 'Lan chưa có cuộc trò chuyện nào');
      await pc.getByRole('button', { name: 'New chat' }).click();
      const dialog = pc.getByRole('dialog', { name: 'New conversation' });
      const search = dialog.getByRole('searchbox', { name: 'Find people' });
      if (TYPE_MS > 0) await search.pressSequentially(lan, { delay: TYPE_MS * 2 });
      else await search.fill(lan);
      await pause(PAUSE_MS / 2);
      await dialog.getByRole('button', { name: new RegExp(lan, 'i') }).click();
      await expect(dialog).toBeHidden();
      await sub('Minh gõ và gửi tin nhắn đầu tiên', 'Lan đang chờ…');
      await type(pc, text(1));
      // Lan's chat is not open: the message arrives in her chat list.
      const row = web.getByRole('button', { name: escape(text(1)) }).first();
      await expect(row).toBeVisible({ timeout: 20_000 });
      await sub('Tin đã gửi đi', 'Tin của Minh tới ngay, hiện trong danh sách chat (chưa mở)');
      await spotlight(row, 'Tin mới từ Minh');
      await pause(PAUSE_MS);
    });

    // ---- 2. Trạng thái đã gửi, đã xem ----
    await test.step('2. Trạng thái đã gửi, đã xem', async () => {
      await chapter('2', 'Trạng thái đã gửi, đã xem', 'Nhìn dấu nhỏ bên phải tin cuối cùng của người gửi.');
      const tick = messageWith(pc, text(1)).locator('.chat-tick');
      await expect(tick).toHaveAttribute('data-receipt', /^(Sent|Delivered)$/, { timeout: 20_000 });
      await sub('Dấu ✓ = tin đã tới máy Lan, nhưng Lan chưa đọc', 'Lan chưa mở cuộc trò chuyện');
      await spotlight(tick, '✓ Đã gửi');
      await pause(PAUSE_MS);
      await sub('Đang chờ Lan đọc…', 'Lan bấm mở cuộc trò chuyện');
      await web.getByRole('button', { name: escape(text(1)) }).first().click();
      await expect(messageWith(web, text(1))).toBeVisible({ timeout: 20_000 });
      await expect(tick).toHaveAttribute('data-receipt', 'Seen', { timeout: 20_000 });
      await sub('Dấu ✓ đổi thành ảnh đại diện của Lan = Lan đã xem', 'Lan đang đọc tin');
      await spotlight(tick, 'Đã xem');
      await pause(PAUSE_MS);
      await sub('Hai người nhắn qua lại', 'Hai người nhắn qua lại');
      await lines(2, 8);
      const lanTick = messageWith(web, text(8)).locator('.chat-tick');
      await expect(lanTick).toHaveAttribute('data-receipt', 'Seen', { timeout: 20_000 });
      await sub('Minh đang mở chat nên đọc ngay', 'Tin của Lan cũng hiện "Đã xem" vì Minh đang mở chat');
      await spotlight(lanTick, 'Minh đã xem');
      await pause(PAUSE_MS);
    });

    // ---- 3. Reaction động ----
    await test.step('3. Reaction động', async () => {
      await chapter('3', 'Reaction động', 'Thả cảm xúc vào tin nhắn: hình động chạy trên cả hai màn hình.');
      await sub('Minh sẽ thấy hình động trên tin của mình', 'Lan rê chuột vào tin, chọn ❤️');
      await react(web, text(7), 'Heart');
      await agree(text(7), [pc, web]);
      await spotlight(chipOf(messageWith(pc, text(7))), '❤️ từ Lan');
      await pause(PAUSE_MS);
      await sub('Minh NHẤN GIỮ 😆: hình động lớn', 'Lan thấy hình động lớn bay lên');
      await react(pc, text(8), 'Haha', { hold: true });
      await agree(text(8), [pc, web]);
      await pause(PAUSE_MS);
      await sub('Minh thấy cảm xúc mới của Lan', 'Lan mở bảng đầy đủ (mũi tên ▾), chọn 😍');
      await react(web, text(7), 'Love eyes', { panel: true });
      await agree(text(7), [pc, web]);
      await spotlight(chipOf(messageWith(pc, text(7))), '❤️ 😍 = 2');
      await pause(PAUSE_MS);
      await lines(9, 10);
      await sub('Minh nhấn giữ 😎 trong bảng đầy đủ', 'Lan thấy 😎 lớn');
      await react(pc, text(10), 'Cool', { hold: true, panel: true });
      await agree(text(10), [pc, web]);
      await lines(11, 14);
    });

    // ---- 4. Bấm reaction liên tục ----
    await test.step('4. Bấm reaction liên tục', async () => {
      await chapter('4', 'Bấm reaction liên tục', 'Minh bấm 20 lần thật nhanh. Không lần nào bị mất, hai bên ra cùng một số.');
      await sub('Minh bấm liên tục 20 lần: ❤️ 😆 😮', 'Lan xem số đếm tăng theo');
      const msg = messageWith(pc, text(14));
      await openBar(pc, msg);
      await barStill(pc);
      const menu = pc.getByRole('menu', { name: 'Pick a reaction' });
      const taps = ['Heart', 'Heart', 'Heart', 'Haha', 'Heart', 'Wow', 'Heart', 'Haha', 'Heart', 'Heart',
        'Wow', 'Heart', 'Haha', 'Heart', 'Heart', 'Wow', 'Heart', 'Haha', 'Heart', 'Heart'];
      for (const label of taps) {
        // The first tap adds the ✕ to the bar and slides its reacts: read the box before every click.
        const box = (await menu.getByRole('menuitem', { name: label, exact: true }).boundingBox())!;
        await pc.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        counted(text(14), label);
        await pause(FAST ? 0 : 250);
      }
      await pc.keyboard.press('Escape');
      await agree(text(14), [pc, web]);
      await sub('20 lần bấm, đủ 20 không thiếu', 'Lan cũng thấy đúng 20');
      await spotlight(chipOf(messageWith(pc, text(14))), '20 lần bấm');
      await spotlight(chipOf(messageWith(web, text(14))), '20 lần bấm');
      await pause(PAUSE_MS * 1.5);
      await lines(15, 18);
      await react(pc, text(18), 'Sad');
      await agree(text(18), [pc, web]);
      await lines(19, 22);
      await react(pc, text(22), 'Angry');
      await agree(text(22), [pc, web]);
    });

    // ---- 5. Đồng bộ đa thiết bị ----
    // Minh signs in on a second device (a browser at the bottom right); Lan's window takes the top right.
    const quarter = Math.floor(frame.height / 2);
    await test.step('5. Đồng bộ đa thiết bị', async () => {
      await chapter('5', 'Đồng bộ đa thiết bị', 'Minh đăng nhập thêm một máy (góc dưới bên phải). Hai máy của Minh luôn giống nhau.');
      await placeWindow(web, { left: frame.x + frame.half, top: frame.y, width: frame.half, height: quarter });
      const twoBridge = await startWebServer(webOptions(env!.server, webClientDir()));
      closers.push(() => twoBridge.close());
      const twoBrowser = await chromium.launch({ headless: false, args: [`--window-position=${frame.x + frame.half},${frame.y + quarter}`, `--window-size=${frame.half},${frame.height - quarter}`] });
      browsers.push(twoBrowser);
      const twoContext = await twoBrowser.newContext({ viewport: null });
      await twoContext.addInitScript(BOTH_ACTIVE);
      two = await twoContext.newPage();
      await two.goto(observedPageUrl(twoBridge.url));
      await sub('Máy 1 của Minh', 'Lan (thu nhỏ lên trên)', 'Minh đăng nhập trên máy thứ 2');
      await signInWeb(two, minh, env!.password);
      await expect(two.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
      await two.getByRole('button', { name: /Lan/ }).first().click({ timeout: 30_000 });
      await expect(messageWith(two, text(1))).toBeVisible({ timeout: 20_000 });
      await agree(text(14), [two]);
      await sub('Máy 1 của Minh', 'Lan', 'Máy mới có ngay đủ tin nhắn và cảm xúc cũ');
      await spotlight(chipOf(messageWith(two, text(14))), 'Cũng 20, giống máy 1');
      await pause(PAUSE_MS);
      await sub('Minh thả 😆 trên PC…', 'Lan nhận 😆', '…máy 2 của Minh cũng thấy ngay');
      await react(pc, text(2), 'Haha');
      await agree(text(2), [pc, web, two]);
      await spotlight(chipOf(messageWith(two, text(2))), '😆 từ máy 1');
      await pause(PAUSE_MS);
      await sub('PC cũng hiện tin Minh gửi từ máy 2', 'Lan nhận tin', 'Minh nhắn từ máy thứ 2');
      await line(23, { from: two, to: [pc, web] });
      await spotlight(messageWith(pc, text(23)), 'Gửi từ máy 2');
      await pause(PAUSE_MS);
      await lines(24, 27);
      await react(web, text(27), 'Heart', { hold: true });
      await react(web, text(27), 'Wow');
      await agree(text(27), [pc, web, two]);
    });

    // ---- 6. Mất mạng rồi online lại ----
    const block = async (route: Route) => { await route.abort('internetdisconnected'); };
    await test.step('6. Mất mạng rồi online lại', async () => {
      await chapter('6', 'Mất mạng rồi online lại', 'Máy của Lan (trên phải) bị mất mạng, rồi có mạng lại. Không tin nào bị mất.');
      gate!.cut();
      await lanContext.route(HTTP_TO_CORE, block);
      const status = web.getByTestId('web-status');
      await expect(status).not.toHaveAttribute('data-state', 'online', { timeout: 30_000 });
      await sub('Minh vẫn online', '📴 LAN ĐANG MẤT MẠNG', 'Minh vẫn online', true);
      await spotlight(status, 'Offline');
      await pause(PAUSE_MS);
      await sub('Minh nhắn 2 tin và thả ❤️', '📴 Mất mạng: Lan chưa nhận được gì', 'Máy 2 của Minh vẫn nhận bình thường', true);
      await line(28, { to: [two!] });
      await line(29, { to: [two!] });
      await react(pc, text(2), 'Heart');
      await expect(messageWith(web, text(28))).toHaveCount(0);
      await pause(PAUSE_MS / 2);
      await sub('Minh chưa nhận được tin của Lan (Lan đang mất mạng)', '📴 Lan vẫn nhắn và thả ❤️ được: tin chờ gửi', 'Chưa có tin của Lan', true);
      await line(30, { to: [] });
      await expect(messageWith(web, text(30))).toBeVisible();
      await spotlight(messageWith(web, text(30)).locator('.chat-tick'), '🕓 Chờ gửi');
      await react(web, text(27), 'Heart');
      await pause(PAUSE_MS);
      await expect(messageWith(pc, text(30))).toHaveCount(0);
      await sub('Chờ Lan có mạng lại…', '📶 Lan có mạng lại', 'Chờ Lan có mạng lại…');
      await lanContext.unroute(HTTP_TO_CORE, block);
      gate!.restore();
      await expect(status).toHaveAttribute('data-state', 'online', { timeout: 60_000 });
      for (const n of [28, 29]) await expect(messageWith(web, text(n))).toBeVisible({ timeout: 30_000 });
      for (const p of [pc, two!]) await expect(messageWith(p, text(30))).toBeVisible({ timeout: 30_000 });
      await agree(text(2), [pc, web, two!]);
      await agree(text(27), [pc, web, two!]);
      await sub('Tin Lan gửi lúc offline đã tới', 'Lan nhận đủ 2 tin và ❤️ bị lỡ', 'Máy 2 cũng nhận tin của Lan');
      await spotlight(messageWith(pc, text(30)), 'Gửi lúc offline, tới khi có mạng');
      await spotlight(messageWith(web, text(29)), 'Tin lỡ, giờ đã nhận');
      await pause(PAUSE_MS * 1.5);
      await line(31);
    });

    // ---- Kết: Minh tỏ tình ----
    await test.step('Kết: Minh tỏ tình', async () => {
      await sub('Minh lấy hết can đảm', 'Lan đang chờ', 'Minh lấy hết can đảm');
      await lines(32, 35);
      await react(pc, text(35), 'See no evil', { panel: true });
      await line(36);
      await react(web, text(36), 'Heart', { hold: true });
      await agree(text(36), [pc, web, two!]);
      await lines(37, 39);
      await react(pc, text(39), 'Love eyes', { hold: true, panel: true });
      await react(web, text(39), 'Heart', { hold: true });
      await line(40);
      await react(web, text(40), 'Kiss', { panel: true });
      for (const body of want.keys()) await agree(body, [pc, web, two!]);
      await pause(PAUSE_MS);
    });

    const end = await Promise.all([pc, web, two!].map((p) => card(p, '✓', 'Xong 6/6', '3 thiết bị, tin nhắn và cảm xúc khớp nhau.', FAST ? 0 : 5000)));
    await Promise.all(end.map((close) => close()));
    await recording?.stop();
    recording = undefined;
  });
});
