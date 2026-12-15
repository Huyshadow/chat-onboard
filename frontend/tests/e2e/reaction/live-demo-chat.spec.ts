import { chromium, expect, test, type Browser, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { startWebServer } from '../../../scripts/web/server';
import { observedPageUrl, signInWeb, webOptions } from '../../helpers/web-accounts';
import { launchApp, signInDesktop } from '../helpers';
import { SEEDED_REACTS } from '../../../src/shared/domain/chat-domain';
import { webClientDir } from './okr-b';
import { addUsers, chipOf, LIVE_SKIP, liveEnv, messageWith, openBar, pause, runId } from './live';

// The chat demo for people watching: two friends chat in a new direct chat, the desktop app on the left half of the screen and the
// browser on the right. Minh (desktop) starts the chat from "New chat", they write 40 messages back and forth, and react the way people
// do: taps, long presses (the big play), the same react tapped again, several kinds on one message from both of them, and reacts beyond
// the bar's six picked from the full panel ("More reacts"). Every message must
// reach the other screen, and after every react both screens must show the same counts, so the demo doubles as an e2e check.
//   pnpm demo:chat                                  the pace of a person (typing shows, a pause after each beat)
//   DEMO_PAUSE_MS=7000 DEMO_TYPE_MS=200 pnpm demo:chat   slower still
//   DEMO_FAST=1 pnpm demo:chat                      as fast as it goes (the check only)
// Each window stands for a different person at their own screen, so both count as active (focused): a received react plays on the
// pill only in an active window, and two windows side by side can't both have the OS focus.

const FAST = process.env.DEMO_FAST === '1';
const PAUSE_MS = Number(process.env.DEMO_PAUSE_MS ?? (FAST ? 0 : 5000));
const TYPE_MS = Number(process.env.DEMO_TYPE_MS ?? (FAST ? 0 : 150));
// A long press is a hold of at least REACT_LONG_PRESS_MS (400) on a react of the bar.
const HOLD_MS = 1500;

type Who = 'minh' | 'lan';
/** The bar's six; any other label (SEEDED_REACTS in chat-domain.ts) is picked from the full panel. */
const BAR = ['Like', 'Heart', 'Haha', 'Wow', 'Sad', 'Angry'];
/** One react: `hold` is a long press, `times` the same react tapped again. `label` is the react's name, as the chip and the picker show it. */
interface React { by: Who; label: string; hold?: boolean; times?: number }
interface Line { from: Who; text: string; reacts?: React[] }

// Minh crush Lan, hai đứa hẹn đi chơi rồi Minh tỏ tình (giọng Gen Z). Bodies are unique: a row is found by its exact text.
const SCRIPT: Line[] = [
  { from: 'minh', text: 'Ê Lan, hôm qua về tới nhà chưa đó 👀' },
  { from: 'lan', text: 'Tới gòi nè, sao dzậy, nhớ tui hả 😏' },
  { from: 'minh', text: 'Ủa sao biết hay dzậy 😳', reacts: [{ by: 'lan', label: 'Heart', hold: true }, { by: 'lan', label: 'Love eyes' }] },
  { from: 'lan', text: 'Đùa thôi mà, ông nhắn trước nên tui đoán đại' },
  { from: 'minh', text: 'Thì... cũng có nhớ xíu xiu' },
  { from: 'lan', text: 'Xíu xiu là bao nhiêu, khai thật đi 🤨', reacts: [{ by: 'minh', label: 'Haha', times: 3 }] },
  { from: 'minh', text: 'Nhiều tới mức mất ngủ luôn á, real' },
  { from: 'lan', text: 'U là trời, sến dữ dzậy 🫣' },
  { from: 'minh', text: 'Sến nhưng mà thật lòng nha' },
  { from: 'lan', text: 'Ok tui ghi nhận, cho 10 điểm thả thính', reacts: [{ by: 'minh', label: 'Cool', hold: true }] },
  { from: 'minh', text: 'Vậy tối thứ Bảy đi coi phim với tui hông?' },
  { from: 'lan', text: 'Phim gì, phim kinh dị là tui khum đi đâu nha' },
  { from: 'minh', text: 'Phim tình cảm, cho hợp không khí 🍿' },
  { from: 'lan', text: 'Okela, chốt kèo 🤙', reacts: [{ by: 'minh', label: 'Like', hold: true }] },
  { from: 'minh', text: 'Tui qua đón bà lúc 7h nha' },
  { from: 'lan', text: 'Mặc đồ gì đây ta, phân vân quá trời' },
  { from: 'minh', text: 'Mặc gì cũng xinh, khỏi lo' },
  { from: 'lan', text: 'Mà khoan, thứ Bảy mẹ tui kêu về quê 😭', reacts: [{ by: 'minh', label: 'Sad' }, { by: 'lan', label: 'Sad' }, { by: 'minh', label: 'Pray' }] },
  { from: 'minh', text: 'Thôi xong, kèo toang thật rồi' },
  { from: 'lan', text: 'Đùa đó, mẹ đổi qua Chủ nhật gòi hihi' },
  { from: 'minh', text: 'Bà làm tui đứng tim luôn á 😤' },
  { from: 'lan', text: 'Ai biểu ông dễ dụ quá chi', reacts: [{ by: 'minh', label: 'Angry' }, { by: 'minh', label: 'Clown', hold: true }] },
  { from: 'minh', text: 'Lần sau tui hông tin nữa đâu nha' },
  { from: 'lan', text: 'Hứa hông lừa nữa, ngoéo tay 🤞' },
  { from: 'minh', text: 'Coi phim xong mình đi ăn gì nè?' },
  { from: 'lan', text: 'Lẩu nấm đi, trời lạnh ăn lẩu là chân ái' },
  { from: 'minh', text: 'Lẩu xong đi dạo hồ, rồi trà sữa full topping 🧋🌙', reacts: [
    { by: 'lan', label: 'Heart', hold: true }, { by: 'lan', label: 'Like' }, { by: 'lan', label: 'Wow' },
    { by: 'minh', label: 'Haha' }, { by: 'minh', label: 'Fire' }, { by: 'lan', label: 'Heart on fire', hold: true },
  ] },
  { from: 'lan', text: 'Ông plan kỹ dữ, slay quá trời' },
  { from: 'minh', text: 'Tại muốn buổi hẹn đầu tiên thật đáng nhớ' },
  { from: 'lan', text: 'Buổi đầu tiên? Vậy là còn buổi sau hả 👀' },
  { from: 'minh', text: 'Nếu bà cho phép thì còn nhiều buổi lắm' },
  { from: 'lan', text: 'Trời ơi tui ngại quá đi 🙈', reacts: [{ by: 'minh', label: 'See no evil' }] },
  { from: 'minh', text: 'Nói thiệt nè, tui thích bà lâu rồi đó', reacts: [{ by: 'lan', label: 'Kiss', hold: true }] },
  { from: 'lan', text: 'Lâu là bao lâu, khai mau' },
  { from: 'minh', text: 'Từ hồi chung nhóm thuyết trình năm ngoái' },
  { from: 'lan', text: 'Hèn chi lúc đó ông toàn giành làm slide giùm tui', reacts: [{ by: 'minh', label: 'Adore' }] },
  { from: 'minh', text: 'Bị phát hiện gòi 😅 Vậy... làm người yêu tui nha?', reacts: [{ by: 'lan', label: 'Wow' }] },
  { from: 'lan', text: 'Cho suy nghĩ 3 giây... 1... 2... 3... OK 🥹', reacts: [{ by: 'minh', label: 'Heart', times: 2 }, { by: 'lan', label: 'Heart', hold: true }, { by: 'minh', label: 'Love eyes', hold: true }] },
  { from: 'minh', text: 'Yeahhh!! Hôm nay tui là người hạnh phúc nhất 🥳', reacts: [{ by: 'lan', label: 'Clap', times: 2 }] },
  { from: 'lan', text: 'Ngủ ngon nha người yêu 💕', reacts: [{ by: 'minh', label: 'Kiss' }, { by: 'lan', label: 'Heart' }, { by: 'minh', label: 'Party', hold: true }] },
];

/** A name banner at the top of a window: who this is and what the step is. It takes no pointer. */
async function caption(page: Page, who: string, text: string) {
  await page.evaluate(([name, line]) => {
    let el = document.getElementById('demo-caption');
    if (!el) {
      el = document.createElement('div');
      el.id = 'demo-caption';
      el.setAttribute('aria-hidden', 'true');
      Object.assign(el.style, {
        position: 'fixed', zIndex: '2147483647', pointerEvents: 'none', top: '8px', left: '50%', transform: 'translateX(-50%)',
        maxWidth: 'calc(100% - 24px)', padding: '6px 14px', borderRadius: '999px', background: 'rgba(0,104,255,0.92)', color: '#FFFFFF',
        font: '600 13px Inter, system-ui, sans-serif', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
      });
      document.body.append(el);
    }
    el.textContent = `${name} · ${line}`;
  }, [who, text]);
}

/** A react's key from its label or its key: the picker says "Heart on fire" where a chip may say "Heartfire" (its key, capitalised). */
const KEYS = new Map<string, string>(SEEDED_REACTS.flatMap((r) => [[r.label.toLowerCase(), r.key], [r.key, r.key]]));
const keyOf = (name: string) => KEYS.get(name.toLowerCase()) ?? name.toLowerCase();

/** The chip's counts by react key ("Reactions: Like 2, Heart on fire 1"); none while there is no chip. */
async function chipCounts(msg: Locator): Promise<Record<string, number>> {
  const chip = chipOf(msg);
  if ((await chip.count()) === 0) return {};
  const words = ((await chip.getAttribute('aria-label', { timeout: 5_000 })) ?? '').replace(/^Reactions: /, '').replace(/, sending$/, '');
  return Object.fromEntries(words.split(', ').map((part) => /^(.+) (\d+)$/.exec(part)).filter((m) => m !== null).map((m) => [keyOf(m[1]!), Number(m[2])]));
}

/** Both windows count as active: see the top of this file. */
const BOTH_ACTIVE = () => { document.hasFocus = () => true; };

test.describe('demo: a direct chat between the desktop app and the browser', () => {
  const env = liveEnv();
  test.skip(!env, LIVE_SKIP);

  let app: ElectronApplication | undefined;
  let browser: Browser | undefined;
  let bridge: Awaited<ReturnType<typeof startWebServer>> | undefined;
  test.afterAll(async () => {
    await browser?.close();
    await bridge?.close();
    await app?.close().catch(() => undefined);
  });

  test('New chat, 40 messages back and forth, taps and long presses, the same counts on both screens', async () => {
    test.setTimeout(20 * 60_000);
    const run = runId();
    const names: Record<Who, string> = { minh: `minh-${run}`, lan: `lan-${run}` };
    addUsers(env!, [names.minh, names.lan]);

    // Minh: the desktop app on the left half of the primary display. Lan: Chromium on the right half.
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

    bridge = await startWebServer(webOptions(env!.server, webClientDir()));
    browser = await chromium.launch({ headless: false, args: [`--window-position=${frame.x + frame.half},${frame.y}`, `--window-size=${frame.half},${frame.height}`] });
    const context = await browser.newContext({ viewport: null });
    await context.addInitScript(BOTH_ACTIVE);
    const web = await context.newPage();
    await web.goto(observedPageUrl(bridge.url));

    const page: Record<Who, Page> = { minh: pc, lan: web };
    const tag: Record<Who, string> = { minh: `PC · ${names.minh}`, lan: `Browser · ${names.lan}` };
    const other = (who: Who): Who => (who === 'minh' ? 'lan' : 'minh');
    const say = async (text: string) => { await caption(pc, tag.minh, text); await caption(web, tag.lan, text); };

    let n = 0;
    async function step(title: string, body: () => Promise<void>) {
      n++;
      await test.step(`${n}. ${title}`, async () => {
        await say(`${n}. ${title}`);
        await body();
        await pause(PAUSE_MS);
      });
    }

    // What each message's chip should read: every tap or long press is one more of its react.
    const want = new Map<string, Record<string, number>>();

    async function type(line: Line) {
      const box = page[line.from].getByLabel('Message', { exact: true });
      await box.click();
      if (TYPE_MS > 0) await box.pressSequentially(line.text, { delay: TYPE_MS });
      else await box.fill(line.text);
      await box.press('Enter');
    }
    async function send(line: Line) {
      await type(line);
      await expect(messageWith(page[other(line.from)], line.text)).toBeVisible({ timeout: 20_000 });
    }

    async function react(text: string, r: React) {
      const p = page[r.by];
      const msg = messageWith(p, text);
      for (let i = 0; i < (r.times ?? 1); i++) {
        await openBar(p, msg);
        const menu = p.getByRole('menu', { name: 'Pick a reaction' });
        if (!BAR.includes(r.label)) {
          // Not on the bar: the chevron opens the full panel, and it stays up a moment so the viewer sees every react.
          await menu.getByRole('button', { name: 'More reacts' }).click();
          await pause(PAUSE_MS / 2);
        }
        const item = menu.getByRole('menuitem', { name: r.label, exact: true });
        if (r.hold) {
          // The bar and panel grow in and their cells slide: a box read before that ends is off (barCentres in live.ts).
          await menu.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).filter((a) => a.effect?.getComputedTiming().endTime !== Infinity).map((a) => a.finished)));
          await item.scrollIntoViewIfNeeded();
          const box = (await item.boundingBox())!;
          await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await p.mouse.down();
          await pause(HOLD_MS);
          await p.mouse.up();
        } else {
          await item.click();
        }
        await p.keyboard.press('Escape');
        const counts = want.get(text) ?? {};
        counts[keyOf(r.label)] = (counts[keyOf(r.label)] ?? 0) + 1;
        want.set(text, counts);
        await pause(PAUSE_MS / 2);
      }
      // Both screens agree with what was tapped.
      for (const who of ['minh', 'lan'] as const) {
        await expect.poll(() => chipCounts(messageWith(page[who], text)), { timeout: 20_000, message: `${who}'s counts on "${text}"` }).toEqual(want.get(text));
      }
    }

    await step('Minh đăng nhập trên app desktop, Lan trên trình duyệt', async () => {
      await signInDesktop(pc, names.minh, 45_000);
      await signInWeb(web, names.lan, env!.password);
      await expect(pc.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
      await expect(web.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
    });

    await step(`Minh tạo chat 1-1 với ${names.lan} từ "New chat"`, async () => {
      await pc.getByRole('button', { name: 'New chat' }).click();
      const dialog = pc.getByRole('dialog', { name: 'New conversation' });
      const search = dialog.getByRole('searchbox', { name: 'Find people' });
      if (TYPE_MS > 0) await search.pressSequentially(names.lan, { delay: TYPE_MS * 2 });
      else await search.fill(names.lan);
      await dialog.getByRole('button', { name: new RegExp(names.lan, 'i') }).click();
      await expect(dialog).toBeHidden();
      await expect(pc.getByRole('heading', { name: names.lan })).toBeVisible();
      await expect(pc.getByText(/Direct message/)).toBeVisible();
    });

    await step('Minh chào; cuộc trò chuyện hiện trong danh sách của Lan và Lan mở ra', async () => {
      await type(SCRIPT[0]!);
      // The first message reaches Lan's list (a row named after Minh, previewing it), not an open thread.
      await web.getByRole('button', { name: new RegExp(SCRIPT[0]!.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).first().click({ timeout: 20_000 });
      await expect(messageWith(web, SCRIPT[0]!.text)).toBeVisible({ timeout: 20_000 });
    });

    await step(`Hai bạn nhắn ${SCRIPT.length} tin, vừa nhắn vừa thả cảm xúc`, async () => {
      for (const [i, line] of SCRIPT.entries()) {
        if (i === 0) continue;
        await say(`${n}. Tin ${i + 1}/${SCRIPT.length} từ ${line.from === 'minh' ? 'Minh' : 'Lan'}`);
        await send(line);
        for (const r of line.reacts ?? []) {
          const how = r.hold ? 'nhấn giữ' : (r.times ?? 1) > 1 ? `bấm ${r.times} lần` : 'bấm';
          await say(`${n}. ${r.by === 'minh' ? 'Minh' : 'Lan'} ${BAR.includes(r.label) ? '' : 'mở bảng cảm xúc, '}${how} ${r.label}`);
          await react(line.text, r);
        }
        await pause(PAUSE_MS / 2);
      }
    });

    // The message with six reacts from both: the chip on each side opens who reacted with what.
    const party = SCRIPT.find((l) => (l.reacts?.length ?? 0) >= 5)!.text;
    await step('Cả hai mở danh sách cảm xúc của tin nhiều cảm xúc nhất', async () => {
      for (const p of [pc, web]) {
        const msg: Locator = messageWith(p, party);
        await msg.scrollIntoViewIfNeeded();
        await p.keyboard.press('Escape');
        await chipOf(msg).click({ timeout: 5_000 });
        await expect(p.getByRole('dialog', { name: 'Reactions' })).toBeVisible();
      }
      await pause(PAUSE_MS * 2);
      for (const p of [pc, web]) await p.keyboard.press('Escape');
    });

    await step('Mọi cảm xúc khớp trên cả hai màn hình', async () => {
      for (const [text, counts] of want) {
        for (const p of [pc, web]) await expect.poll(() => chipCounts(messageWith(p, text)), { timeout: 15_000 }).toEqual(counts);
      }
      await say(`Xong · ${SCRIPT.length} tin nhắn, ${[...want.values()].reduce((s, c) => s + Object.values(c).reduce((a, b) => a + b, 0), 0)} cảm xúc, hai màn hình khớp nhau`);
      await pause(PAUSE_MS * 3);
    });
  });
});
