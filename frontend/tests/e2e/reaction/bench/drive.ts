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
 *  (the chat list reorders and badges change).
 *  `storm` = a reaction flood on the viewer's OWN messages (only the author's page plays received taps, spec 5.6): STORM_TARGETS
 *  messages the viewer wrote sit at the bottom, on screen, and every noise device reacts on them BENCH_STORM_HZ times a second
 *  (random emoji, one in STORM_BIG_EVERY a long press). No message noise, so the targets stay in view. It measures the receive
 *  strategy (REACTION_RECEIVE_PLAY, REACTION_RECEIVE_LIMIT): plays started, dropped, the most at once, against fps and long tasks. */
export type NoiseMode = 'kr1' | 'heavy' | 'storm';
export const noiseMode = (): NoiseMode => (process.env.BENCH_NOISE === 'heavy' || process.env.BENCH_NOISE === 'storm' ? process.env.BENCH_NOISE : 'kr1');
/** BENCH_STORM_TARGETS (default 12): how many of the viewer's messages are flooded. Above ~12 the web page is made taller so they all
 *  stay on screen (only a seen pill plays); the desktop window fills the screen instead. `targetsOnScreen` in the result says how
 *  many really were. */
const STORM_TARGETS = Number(process.env.BENCH_STORM_TARGETS ?? 12);
const STORM_ROW_PX = 64;
const STORM_BIG_EVERY = 10;
/** Per device; under the CS limit of 20 a second (burst 40), so nothing is refused: 12 devices × 15 = 180 reactions a second. */
const stormHz = () => Number(process.env.BENCH_STORM_HZ ?? 15);

export interface BenchChat {
  device: WebDevice; page: Page;
  /** The message the picker is opened on: the reacted target (kr1), or the newest row (heavy: the viewer follows the bottom). */
  msg: () => Locator;
  conv: number; wires: WireDevice[];
  /** heavy: the other busy conversations and the devices that write there. */
  others: { conv: number; wires: WireDevice[] }[];
  /** storm: the viewer's own messages the noise reacts on (server ids). */
  targets: number[];
  close(): Promise<void>;
}

export async function setupConversation(env: LiveEnv, run: string): Promise<BenchChat> {
  const viewer = accountName(run, 'viewer');
  const reactor = accountName(run, 'reactor');
  const noisy = Array.from({ length: NOISE_DEVICES }, (_, i) => accountName(run, `noise${String(i + 1).padStart(2, '0')}`));
  const title = `bench-${run}`;
  const heavy = noiseMode() !== 'kr1';
  addUsers(env, [viewer, reactor, ...noisy]);
  const conv = await createGroup(env, viewer, [reactor, ...noisy], title);
  // heavy: two more conversations the viewer is in, each written to by 4 of the noise accounts on their own devices.
  const others: BenchChat['others'] = [];
  if (noiseMode() === 'heavy') {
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
  // storm: the viewer's own messages, written from a second device of the viewer, last in the chat (on screen at the bottom).
  const targets: number[] = [];
  const viewerWire = noiseMode() === 'storm' ? await WireDevice.connect(env, viewer, 'storm') : null;
  for (let i = 0; viewerWire && i < STORM_TARGETS; i += 1) {
    const sent = await viewerWire.send(conv, `storm target ${i}`);
    if (sent?.server_id) targets.push(sent.server_id);
  }
  // The harness flag makes the page log every play (bench-hooks.ts) and main-thread kinds record their frame times.
  const device = await openLiveDevice(web, env, viewer, title, async (context) => {
    await context.addInitScript(() => { window.__REACTION_LOAD_E2E__ = true; });
    await installEventTiming(context);
  });
  const page = device.page;
  // storm and heavy, desktop: the app's real window fills the screen's work area, so what the bench measures is what a person sees
  // (an emulated viewport larger than the window drew rows the window then cut off). How many flooded messages fit is
  // `targetsOnScreen`. Web (headless): the page is made tall enough for every flooded message. Web with HEADED=1 (a run to watch):
  // the page fills the screen's free area, like the desktop window, so the whole chat is on screen.
  const app = web.apps.at(-1);
  if (!app && process.env.HEADED === '1') {
    const area = await page.evaluate(() => ({ width: screen.availWidth, height: screen.availHeight - 90 }));
    await page.setViewportSize(area).catch(() => undefined);
  } else if (heavy && app) {
    await app.evaluate(({ BrowserWindow, screen }) => {
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find((w) => w.isVisible());
      if (win) win.setBounds(screen.getDisplayMatching(win.getBounds()).workArea);
    }).catch(() => undefined);
  } else if (viewerWire && STORM_TARGETS > 12) {
    await page.setViewportSize({ width: 1280, height: Math.min(4000, 200 + STORM_TARGETS * STORM_ROW_PX) }).catch(() => undefined);
  }
  if (viewerWire) {
    // storm: the target page holds the newest 50 rows, so the reacted first message is above it; the viewer's own last one is the anchor.
    await expect(messageRows(page).last()).toContainText(`storm target ${STORM_TARGETS - 1}`, { timeout: 30_000 });
  } else {
    await expect(messageRows(page).first()).toContainText(`bench target ${run}`, { timeout: 30_000 });
    await expect(chipOf(messageRows(page).first())).toBeVisible({ timeout: 30_000 });
  }
  // kr1: scrolled to the top, the target stays tappable while the noise arrives below it. heavy: left at the bottom.
  if (!heavy) await page.getByRole('log', { name: 'Messages' }).evaluate((el) => { el.scrollTop = 0; });
  return {
    device, page, msg: heavy ? () => messageRows(page).last() : () => messageRows(page).first(), conv, wires, others, targets,
    close: async () => {
      for (const w of [...wires, reactorWire, ...others.flatMap((o) => o.wires), ...(viewerWire ? [viewerWire] : [])]) w.close();
      await web.close();
      await proxy.close();
    },
  };
}

/** The scenario's noise for `seconds`: the KR1 stream into the open chat; heavy adds reactions on the newest messages
 *  (4 a second, on a message one device posts each second) and 8 msg/s into each of the two other conversations. */
export async function runBenchNoise(chat: BenchChat, seconds: number, tag: string): Promise<NoiseResult & { reactions: number }> {
  if (noiseMode() === 'storm') return runStorm(chat, seconds);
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

/** storm: every noise device reacts on the viewer's targets at BENCH_STORM_HZ, not waiting for each answer (the CS limit is the pace). */
async function runStorm(chat: BenchChat, seconds: number): Promise<NoiseResult & { reactions: number }> {
  return stormReacts(chat.wires, chat.conv, chat.targets, stormHz(), seconds);
}

/** A reaction storm: each device reacts `hz` times a second for `seconds` on the targets (random emoji, one in STORM_BIG_EVERY a
 *  long press), the devices spread evenly over each period. Shared by the storm bench and KR1's storm window. */
export async function stormReacts(wires: WireDevice[], conv: number, targets: number[], hz: number, seconds: number): Promise<NoiseResult & { reactions: number }> {
  const t0 = Date.now() + 200;
  const verdicts: Promise<boolean>[] = [];
  await Promise.all(wires.map(async (w, n) => {
    const offset = (n / wires.length) * (1000 / hz);
    for (let i = 0; i < Math.floor(seconds * hz); i += 1) {
      const wait = t0 + offset + (i * 1000) / hz - Date.now();
      if (wait > 0) await pause(wait);
      const k = n * 7919 + i;
      const target = targets[k % targets.length]!;
      const emoji = KEY_OF[REACT_LABELS[k % REACT_LABELS.length]!]!;
      verdicts.push(w.react(conv, target, emoji, k % STORM_BIG_EVERY === 0 ? 'big' : undefined).then(() => true, () => false));
    }
  }));
  const done = await Promise.all(verdicts);
  const saved = done.filter(Boolean).length;
  return { sent: verdicts.length, saved, lost: verdicts.length - saved, perSec: saved / seconds, seconds, reactions: saved };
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

/** click: one click every CLICK_EVERY_MS, far apart enough that each one's after-effects are measured apart (clickImpact). */
const CLICK_EVERY_MS = 700;

/** click: a real (trusted) click on empty page: the thread's left margin, beside the viewer's own right-aligned bubbles, where
 *  no handler of ours listens. Only the browser's own work runs (hit test, :hover/:active/:focus, selection, repaint). */
async function emptyClick(page: Page): Promise<void> {
  const box = await page.getByRole('log', { name: 'Messages' }).boundingBox();
  if (!box) throw new Error('no message log');
  await page.mouse.click(box.x + 24, box.y + box.height / 2);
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

export type Scenario = 'idle' | 'load' | 'interaction' | 'scroll' | 'click' | 'abort-off' | 'abort-on';

/** One phase of a scroll cycle, on the page's clock (performance.now): how fast it scrolled and how smoothly the page drew. */
export interface ScrollPhase { name: ScrollPhaseName; from: number; to: number; px: number; frames: number; maxGapMs: number }
export type ScrollPhaseName = 'fast-away' | 'off-screen' | 'fast-back' | 'settle' | 'slow-read' | 'bounce' | 'rest';
/** px/s of the flings and of the reading scroll: above and below REACTION_SCROLL_SPEED_LIMIT_PX_S (800). */
export const SCROLL_FAST_PX_S = 3_000;
export const SCROLL_SLOW_PX_S = 400;

// scroll: one cycle (~5 s) driven inside the page on requestAnimationFrame, so the speeds are exact and the page's own scroll
// events reach the receive rules' gate (receive-rules.ts). A fast fling takes the flooded messages off screen, they stay off
// 500 ms (a running received play must stop), a fling brings them back, then a slow reading scroll (plays may start), a short
// bounce (a play must not be cut) and a rest.
async function scrollCycle(page: Page): Promise<ScrollPhase[]> {
  return page.getByRole('log', { name: 'Messages' }).evaluate(async (box, speeds) => {
    const phases: ScrollPhase[] = [];
    const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
    // Moves the box by `px` (negative = up) at `pxS`, or holds still `holdMs`; one frame at a time.
    const run = async (name: ScrollPhaseName, px: number, pxS: number, holdMs = 0) => {
      const from = await frame();
      let last = from;
      let frames = 0;
      let maxGapMs = 0;
      let moved = 0;
      const ms = holdMs || (Math.abs(px) / pxS) * 1000;
      while (last - from < ms) {
        const now = await frame();
        frames += 1;
        maxGapMs = Math.max(maxGapMs, now - last);
        if (px !== 0) {
          const step = Math.sign(px) * Math.min(Math.abs(px) - Math.abs(moved), (pxS * (now - last)) / 1000);
          box.scrollTop += step;
          moved += step;
        }
        last = now;
      }
      phases.push({ name, from, to: last, px: Math.round(Math.abs(moved)), frames, maxGapMs: Math.round(maxGapMs * 10) / 10 });
    };
    const toBottom = () => Math.max(0, box.scrollHeight - box.clientHeight - box.scrollTop);
    await run('fast-away', -Math.min(2_400, box.scrollTop), speeds.fast);
    await run('off-screen', 0, 1, 500);
    await run('fast-back', toBottom(), speeds.fast);
    await run('settle', 0, 1, 300);
    await run('slow-read', -Math.min(300, box.scrollTop), speeds.slow);
    await run('slow-read', toBottom(), speeds.slow);
    await run('bounce', -Math.min(120, box.scrollTop), 2_400);
    await run('bounce', toBottom(), 2_400);
    await run('rest', 0, 1, 1_500);
    return phases;
  }, { fast: SCROLL_FAST_PX_S, slow: SCROLL_SLOW_PX_S });
}

/** Drives `scenario` for `seconds`; returns how many cycles ran and how many actions failed (a closed picker, a moved row). */
export async function drive(page: Page, msgOf: () => Locator, scenario: Scenario, seconds: number): Promise<{ cycles: number; failed: number; scroll?: ScrollPhase[] }> {
  const until = Date.now() + seconds * 1000;
  let cycles = 0;
  let failed = 0;
  if (scenario === 'idle') {
    await pause(seconds * 1000);
    return { cycles, failed };
  }
  if (scenario === 'click') {
    while (Date.now() < until - 500) {
      try {
        await emptyClick(page);
      } catch {
        failed += 1;
      }
      cycles += 1;
      await pause(CLICK_EVERY_MS);
    }
    return { cycles, failed };
  }
  if (scenario === 'scroll') {
    const scroll: ScrollPhase[] = [];
    while (Date.now() < until - 5_500) {
      try {
        scroll.push(...(await scrollCycle(page)));
      } catch {
        failed += 1;
      }
      cycles += 1;
    }
    return { cycles, failed, scroll };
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

/**
 * scroll: what the phases add up to. FPS per kind of phase (frames over its time), the longest gap between two frames, and the
 * plays that started inside each kind: none should start in a fast fling (9b) or while the pill is off screen, a slow reading
 * scroll still plays, and `cut` counts plays that ended `stopped` (19: the off-screen stop; a bounce must not add to it).
 */
export function scrollSummary(phases: ScrollPhase[], plays: { at: number; result: { outcome: string } }[]) {
  const kinds: Record<string, ScrollPhaseName[]> = { fast: ['fast-away', 'fast-back'], off: ['off-screen'], slow: ['slow-read'], bounce: ['bounce'], still: ['settle', 'rest'] };
  const out: Record<string, number | null> = {};
  for (const [kind, names] of Object.entries(kinds)) {
    const ps = phases.filter((p) => names.includes(p.name));
    const ms = ps.reduce((n, p) => n + (p.to - p.from), 0);
    out[`${kind}Fps`] = ms > 0 ? Math.round((ps.reduce((n, p) => n + p.frames, 0) / ms) * 10_000) / 10 : null;
    out[`${kind}MaxGapMs`] = ps.length ? Math.max(...ps.map((p) => p.maxGapMs)) : null;
    out[`${kind}Starts`] = plays.filter((pl) => ps.some((p) => pl.at >= p.from && pl.at <= p.to)).length;
  }
  // The bunch-up when a fling ends: the most plays that started within 100 ms of each other while still (stagger spreads them).
  const stillNames = kinds.still ?? [];
  const still = plays.map((pl) => pl.at).filter((at) => phases.some((p) => stillNames.includes(p.name) && at >= p.from && at <= p.to)).sort((a, b) => a - b);
  let peak = 0;
  for (let i = 0, j = 0; j < still.length; j += 1) {
    while (still[j]! - still[i]! >= 100) i += 1;
    peak = Math.max(peak, j - i + 1);
  }
  out.stillPeak100 = peak;
  out.cut = plays.filter((p) => p.result.outcome === 'stopped').length;
  out.cycles = phases.filter((p) => p.name === 'rest').length;
  out.px = phases.reduce((n, p) => n + p.px, 0);
  return out;
}

/**
 * scroll: the plays that started in each 50 ms after a fling stops (from the start of each `settle` phase, for 1 s), per fling.
 * Without the stagger the plays a fling held back show as one spike ~100 ms in; with it they spread over the next bins.
 */
export function afterFlingTimeline(phases: ScrollPhase[], plays: { at: number }[], binMs = 50, spanMs = 1_000) {
  const settles = phases.filter((p) => p.name === 'settle');
  const bins = new Array<number>(Math.ceil(spanMs / binMs)).fill(0);
  for (const p of settles) {
    for (const pl of plays) {
      const dt = pl.at - p.from;
      if (dt >= 0 && dt < spanMs) bins[Math.floor(dt / binMs)]! += 1;
    }
  }
  return { binMs, flings: settles.length, perFling: bins.map((n) => (settles.length ? Math.round((n / settles.length) * 100) / 100 : 0)) };
}

/** storm: how many of the viewer's flooded messages have their pill at least half on screen (the rule a received play needs). */
export async function stormTargetsOnScreen(page: Page): Promise<number> {
  return page.evaluate(() => {
    let n = 0;
    for (const row of Array.from(document.querySelectorAll('[data-testid=chat-message]'))) {
      if (!row.textContent?.includes('storm target')) continue;
      const pill = row.querySelector('[data-testid=message-reacts]') ?? row;
      const r = pill.getBoundingClientRect();
      const shown = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
      if (r.height > 0 && shown / r.height >= 0.5) n += 1;
    }
    return n;
  });
}
