import path from 'node:path';
import { expect, type Locator, type Page } from '@playwright/test';
import {
  KEY_OF, REACT_LABELS, WireDevice, accountName, addUsers, barCentres, barItem, chipOf, createGroup, messageRows, messageWith, openBar, openLiveDevice, pause,
  runNoise, startCsProxy, startLiveWeb, type LiveEnv, type NoiseResult, type WebDevice,
} from '../live';
import { installEventTiming } from './probes';

// Renderer benchmark, in the real chat app (user, 6 Dec): the KR1 setup (a viewer with a group conversation open, a reacted
// message at the top, 12 noise devices) and the fixed schedules each scenario drives through the real UI. Every renderer
// gets exactly the same actions, so the only difference between runs is the renderer.

export const NOISE_DEVICES = 12;
export const NOISE_HZ = 4.5;
const FILLERS = 40;
const HOLD_MS = 480;

/** BENCH_NOISE: `kr1` = the KR1 noise into the open chat, the viewer scrolled to the top (most new rows never render);
 *  `heavy` = noise that lands on the main thread as an active reader sees it: the viewer at the BOTTOM (every new message is
 *  rendered and followed), the noise devices react to the newest messages (chips redraw), and two other conversations are busy
 *  (the chat list reorders and badges change). */
export type NoiseMode = 'kr1' | 'heavy';
export const noiseMode = (): NoiseMode => (process.env.BENCH_NOISE === 'heavy' ? 'heavy' : 'kr1');

export interface BenchChat {
  device: WebDevice; page: Page;
  /** The message the picker is opened on: the reacted target (kr1), or the newest row (heavy: the viewer follows the bottom). */
  msg: () => Locator;
  conv: number; wires: WireDevice[];
  /** heavy: the other busy conversations and the devices that write there. */
  others: { conv: number; wires: WireDevice[] }[];
  close(): Promise<void>;
}

export async function setupConversation(env: LiveEnv, run: string): Promise<BenchChat> {
  const viewer = accountName(run, 'viewer');
  const reactor = accountName(run, 'reactor');
  const noisy = Array.from({ length: NOISE_DEVICES }, (_, i) => accountName(run, `noise${String(i + 1).padStart(2, '0')}`));
  const title = `bench-${run}`;
  const heavy = noiseMode() === 'heavy';
  addUsers(env, [viewer, reactor, ...noisy]);
  const conv = await createGroup(env, viewer, [reactor, ...noisy], title);
  // heavy: two more conversations the viewer is in, each written to by 4 of the noise accounts on their own devices.
  const others: BenchChat['others'] = [];
  if (heavy) {
    for (const k of [0, 1]) {
      const members = noisy.slice(k * 4, k * 4 + 4);
      const other = await createGroup(env, viewer, members, `bench-other${k}-${run}`);
      others.push({ conv: other, wires: await Promise.all(members.map((u) => WireDevice.connect(env, u, `other${k}`))) });
    }
  }
  const wires = await Promise.all(noisy.map((u) => WireDevice.connect(env, u, 'noise')));
  const reactorWire = await WireDevice.connect(env, reactor, 'reactor');
  const proxy = await startCsProxy(env);
  const web = await startLiveWeb(env, proxy, process.env.HEADED === '1');
  const target = await wires[0]!.send(conv, `bench target ${run}`);
  await reactorWire.react(conv, target!.server_id!, 'heart');
  for (let i = 0; i < FILLERS; i += 1) await wires[i % wires.length]!.send(conv, `filler ${i}`);
  // The harness flag makes the page log every play (bench-hooks.ts) and main-thread kinds record their frame times.
  const device = await openLiveDevice(web, env, viewer, title, async (context) => {
    await context.addInitScript(() => { window.__REACTION_LOAD_E2E__ = true; });
    await installEventTiming(context);
  });
  const page = device.page;
  await expect(messageRows(page).first()).toContainText(`bench target ${run}`, { timeout: 30_000 });
  await expect(chipOf(messageRows(page).first())).toBeVisible({ timeout: 30_000 });
  // kr1: scrolled to the top, the target stays tappable while the noise arrives below it. heavy: left at the bottom.
  if (!heavy) await page.getByRole('log', { name: 'Messages' }).evaluate((el) => { el.scrollTop = 0; });
  return {
    device, page, msg: heavy ? () => messageRows(page).last() : () => messageRows(page).first(), conv, wires, others,
    close: async () => {
      for (const w of [...wires, reactorWire, ...others.flatMap((o) => o.wires)]) w.close();
      await web.close();
      await proxy.close();
    },
  };
}

/** The scenario's noise for `seconds`: the KR1 stream into the open chat; heavy adds reactions on the newest messages
 *  (4 a second, on a message one device posts each second) and 8 msg/s into each of the two other conversations. */
export async function runBenchNoise(chat: BenchChat, seconds: number, tag: string): Promise<NoiseResult & { reactions: number }> {
  const main = runNoise(chat.wires, chat.conv, NOISE_HZ, seconds, tag);
  if (noiseMode() !== 'heavy') return { ...(await main), reactions: 0 };
  const others = chat.others.map((o) => runNoise(o.wires, o.conv, 2, seconds, `${tag}-other`));
  let reactions = 0;
  const react = (async () => {
    const until = Date.now() + seconds * 1000;
    let latest: number | undefined;
    for (let i = 0; Date.now() < until; i += 1) {
      const w = chat.wires[i % chat.wires.length]!;
      if (i % 4 === 0) latest = (await w.send(chat.conv, `${tag} react-me ${i}`).catch(() => null))?.server_id ?? latest;
      if (latest !== undefined) {
        await w.react(chat.conv, latest, KEY_OF[REACT_LABELS[i % REACT_LABELS.length]!]!).then(() => { reactions += 1; }, () => undefined);
      }
      await pause(250);
    }
  })();
  const [result] = await Promise.all([main, ...others, react]);
  return { ...result, reactions };
}

/** One load cycle: the picker open 1.5 s (its hover loops play), a long press (effect + activate), a tap on the bar. */
async function loadCycle(page: Page, msg: Locator, i: number): Promise<void> {
  if (noiseMode() === 'heavy') return heavyLoadCycle(page, msg, i);
  const label = REACT_LABELS[i % REACT_LABELS.length]!;
  await openBar(page, msg);
  await pause(1_500);
  const at = (await barCentres(page))[KEY_OF[label]!]!;
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await pause(HOLD_MS);
  await page.mouse.up();
  await pause(600);
  await openBar(page, msg);
  await page.getByRole('menuitem', { name: REACT_LABELS[(i + 1) % REACT_LABELS.length]!, exact: true }).click({ timeout: 4_000 });
  await pause(300);
}

/**
 * heavy: the same cycle on one message, sent to the bar's own elements. The viewer follows the bottom at 54 msg/s, so every row
 * moves all the time: a pointer cannot rest on a bubble or hold a press on a moving choice (the press is cancelled when the
 * choice slides away), and `.last()` names another message each time it is read. So the cycle pins the newest message by its
 * text and dispatches the events the real pointer would (contextmenu opens the bar, pointerdown/up the long press, click the tap)
 * at the same times. These are untrusted events: Event Timing does not see them, so input numbers come from typing and scrolling.
 */
async function heavyLoadCycle(page: Page, newest: Locator, i: number): Promise<void> {
  const body = await newest.locator('.chat-body').first().textContent({ timeout: 4_000 });
  const msg = body ? messageWith(page, body).first() : newest;
  const menu = msg.getByRole('menu', { name: 'Pick a reaction' });
  const open = async () => {
    if (await menu.isVisible()) return;
    await msg.locator('.chat-bubble').dispatchEvent('contextmenu');
    await menu.waitFor({ state: 'visible', timeout: 4_000 });
  };
  await page.keyboard.press('Escape');
  await open();
  await pause(1_500);
  const held = barItem(msg, REACT_LABELS[i % REACT_LABELS.length]!);
  await held.dispatchEvent('pointerdown', { pointerType: 'mouse', isPrimary: true, button: 0 });
  await pause(HOLD_MS);
  await held.dispatchEvent('pointerup', { pointerType: 'mouse', isPrimary: true, button: 0 });
  await pause(600);
  await open();
  await barItem(msg, REACT_LABELS[(i + 1) % REACT_LABELS.length]!).dispatchEvent('click');
  await pause(300);
}

/** Typing and scrolling while the plays run: 20 characters at 50 ms each, then 3 wheel scrolls of 600 px over the thread. */
async function interactCycle(page: Page): Promise<void> {
  const composer = page.getByLabel('Message', { exact: true });
  await composer.click();
  await composer.pressSequentially('bench typing 12345678', { delay: 50 });
  await composer.fill('');
  const box = await page.getByRole('log', { name: 'Messages' }).boundingBox();
  if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let k = 0; k < 3; k += 1) {
    await page.mouse.wheel(0, k % 2 === 0 ? 600 : -600);
    await pause(150);
  }
}

/** Screenshots of the renderer at work, taken AFTER the measured window (a capture costs CPU/GPU, so never inside it): the chat at
 *  rest, the picker with its hover loops, a long press mid-animation, and a tap's play. Best effort: a shot that fails is skipped. */
export async function captureShots(page: Page, msg: Locator, dir: string): Promise<string[]> {
  const saved: string[] = [];
  const shot = async (name: string) => {
    try {
      await page.screenshot({ path: path.join(dir, `${name}.png`) });
      saved.push(`${name}.png`);
    } catch {
      // the page went away or the capture timed out: the run's numbers stand without it
    }
  };
  try {
    await page.keyboard.press('Escape').catch(() => undefined);
    await pause(400);
    await shot('1-chat');
    await openBar(page, msg);
    await pause(700);
    await shot('2-picker-hover');
    const at = (await barCentres(page))[KEY_OF.Heart!]!;
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await pause(HOLD_MS);
    await page.mouse.up();
    await pause(250);
    await shot('3-long-press-big');
    await pause(1_200);
    await openBar(page, msg);
    await page.getByRole('menuitem', { name: 'Like', exact: true }).click({ timeout: 4_000 });
    await pause(150);
    await shot('4-tap');
  } catch {
    // a step of the UI did not answer: keep the shots taken so far
  }
  return saved;
}

export type Scenario = 'idle' | 'load' | 'interaction' | 'abort-off' | 'abort-on';

/** Drives `scenario` for `seconds`; returns how many cycles ran and how many actions failed (a closed picker, a moved row). */
export async function drive(page: Page, msgOf: () => Locator, scenario: Scenario, seconds: number): Promise<{ cycles: number; failed: number }> {
  const until = Date.now() + seconds * 1000;
  let cycles = 0;
  let failed = 0;
  if (scenario === 'idle') {
    await pause(seconds * 1000);
    return { cycles, failed };
  }
  while (Date.now() < until - 500) {
    try {
      await loadCycle(page, msgOf(), cycles);
      if (scenario !== 'load') await interactCycle(page);
    } catch {
      failed += 1;
      await page.keyboard.press('Escape').catch(() => undefined);
    }
    cycles += 1;
  }
  await page.keyboard.press('Escape').catch(() => undefined);
  return { cycles, failed };
}
