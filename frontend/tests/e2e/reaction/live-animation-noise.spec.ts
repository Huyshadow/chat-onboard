import { expect, test } from '@playwright/test';
import { recordCheck } from '../../helpers/reaction/report';
import {
  KEY_OF, LIVE_SKIP, LONG_TASK_MS, REACT_LABELS, WireDevice, accountName, addUsers, barCentres, chipOf, createGroup, liveEnv, messageRows, openBar, pageNow,
  pause, probeControl, readPlays, readWindow, runId, runNoise, startCsProxy, startLiveWeb, openWebDevice,
} from './live';

// OKR criterion 1 (animation, under noise): the viewer has a conversation open with a reacted message while NOISE_DEVICES other
// devices send NOISE_HZ x NOISE_DEVICES messages a second into that same conversation for NOISE_SECONDS, and taps and long-presses
// reactions through the real UI. Every 1 s window of the page's rAF must reach 50 fps and no long task may pass 50 ms.
// Run: bash scripts/test-live.sh ui tests/e2e/reaction/live-animation-noise.spec.ts  (HEADED=1 opens a visible window)

const NOISE_DEVICES = 12;
const NOISE_HZ = 4.5;
const NOISE_SECONDS = 20;
const NOISE_MIN_PER_SEC = 40;
const FPS_MIN = 50;
const FILLERS = 40;
const HOLD_MS = 480;

const live = liveEnv();

test.describe('live OKR 1: reaction animation under noise', () => {
  test.skip(!live, LIVE_SKIP);

  test('rAF >= 50 fps in every 1 s window and no long task > 50 ms while 54 msg/s arrive', async () => {
    test.setTimeout(300_000);
    const env = live!;
    const run = runId();
    const viewer = accountName(run, 'viewer');
    const reactor = accountName(run, 'reactor');
    const noisy = Array.from({ length: NOISE_DEVICES }, (_, i) => accountName(run, `noise${String(i + 1).padStart(2, '0')}`));
    const title = `okr-noise-${run}`;
    addUsers(env, [viewer, reactor, ...noisy]);
    const conv = await createGroup(env, viewer, [reactor, ...noisy], title);
    const wires = await Promise.all(noisy.map((u) => WireDevice.connect(env, u, 'noise')));
    const reactorWire = await WireDevice.connect(env, reactor, 'reactor');
    const proxy = await startCsProxy(env);
    const web = await startLiveWeb(env, proxy, process.env.HEADED === '1');
    try {
      // The reacted message comes first, then enough messages under it that the thread scrolls: scrolled to its top the viewer stays
      // there while the noise arrives (the thread follows the bottom only for a reader at the bottom), so the message stays tappable.
      const target = await wires[0]!.send(conv, `okr target ${run}`);
      expect(target?.server_id, 'the target message was not saved').toBeGreaterThan(0);
      await reactorWire.react(conv, target!.server_id!, 'heart');
      for (let i = 0; i < FILLERS; i += 1) await wires[i % wires.length]!.send(conv, `filler ${i}`);

      const alice = await openWebDevice(web, env, viewer, title);
      const page = alice.page;
      const thread = page.getByRole('log', { name: 'Messages' });
      await expect(messageRows(page).first()).toContainText(`okr target ${run}`, { timeout: 30_000 });
      await expect(chipOf(messageRows(page).first())).toBeVisible({ timeout: 30_000 });
      await thread.evaluate((el) => { el.scrollTop = 0; });
      const msg = messageRows(page).first();

      // Warm up: the bar once (loads the clips), so the window measures the steady state of tapping, not the first import.
      await openBar(page, msg);
      await page.getByRole('menuitem', { name: 'Like', exact: true }).click();
      await page.keyboard.press('Escape');
      await pause(1_500);

      // The window: noise and taps run for NOISE_SECONDS together.
      const start = await pageNow(page);
      const began = Date.now();
      const actions = { bar: 0, chip: 0, barHold: 0, chipHold: 0, failed: 0 };
      const taps = (async () => {
        let i = 0;
        while (Date.now() - began < NOISE_SECONDS * 1000 - 900) {
          const label = REACT_LABELS[Math.floor(Math.random() * REACT_LABELS.length)]!;
          try {
            switch (i % 4) {
              case 0: // a tap on the bar
                await openBar(page, msg);
                await page.getByRole('menuitem', { name: label, exact: true }).click({ timeout: 4_000 });
                actions.bar += 1;
                break;
              case 1: // a tap on the chip
                await chipOf(msg).click({ timeout: 4_000 });
                actions.chip += 1;
                break;
              case 2: { // a long press on the bar: the big play
                await openBar(page, msg);
                const at = (await barCentres(page))[KEY_OF[label]!]!;
                await page.mouse.move(at.x, at.y);
                await page.mouse.down();
                await pause(HOLD_MS);
                await page.mouse.up();
                actions.barHold += 1;
                break;
              }
              default: { // a long press on the chip
                const box = await chipOf(msg).boundingBox();
                if (!box) throw new Error('no chip');
                await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
                await page.mouse.down();
                await pause(HOLD_MS);
                await page.mouse.up();
                actions.chipHold += 1;
              }
            }
          } catch {
            actions.failed += 1;
          }
          i += 1;
          await pause(250);
        }
      })();
      const [noise] = await Promise.all([runNoise(wires, conv, NOISE_HZ, NOISE_SECONDS, `noise-${run}`), taps]);
      const end = await pageNow(page);
      const measured = await readWindow(page, start, end);
      const plays = await readPlays(page);
      const rows = await messageRows(page).count();
      const control = await probeControl(page);
      expect(control, 'the long-task probe did not see an injected 120 ms block').toBe(true);

      const played = plays.tap + plays.big;
      const scenario = `probe control saw an injected 120 ms block; ${NOISE_DEVICES} devices, ${noise.perSec.toFixed(1)} msg/s saved (${noise.saved}/${noise.sent}) for ${NOISE_SECONDS} s into the open chat (${rows} rows on the page); `
        + `viewer actions bar ${actions.bar}, chip ${actions.chip}, bar hold ${actions.barHold}, chip hold ${actions.chipHold}, failed ${actions.failed}; plays started tap ${plays.tap}, big ${plays.big}`;
      const valid = noise.perSec >= NOISE_MIN_PER_SEC && played > 0;
      const why = noise.perSec < NOISE_MIN_PER_SEC ? `noise below ${NOISE_MIN_PER_SEC} msg/s` : played === 0 ? 'no animation played (assets or renderer missing)' : '';
      const mode = process.env.HEADED === '1' ? 'headed' : 'headless';

      const fpsOk = measured.fps.length >= NOISE_SECONDS - 1 && measured.minFps >= FPS_MIN;
      recordCheck({
        row: 'animation', name: 'fps-noise', tier: 'playwright',
        measured: `${mode}; min ${measured.minFps} / p5 ${measured.p5Fps} fps over ${measured.fps.length} x 1 s [${measured.fps.join(', ')}]; ${scenario}${valid ? '' : `; NOT VALID: ${why}`}`,
        threshold: `every 1 s rAF window >= ${FPS_MIN} fps with >= ${NOISE_MIN_PER_SEC} msg/s of noise for ${NOISE_SECONDS} s`,
        status: !valid ? 'deferred' : fpsOk ? 'pass' : 'fail',
      });
      recordCheck({
        row: 'animation', name: 'longtasks-noise', tier: 'playwright',
        measured: `${mode}; ${measured.longTasks} long tasks > ${LONG_TASK_MS} ms, worst task ${Math.round(measured.worstTaskMs)} ms in the window; ${scenario}${valid ? '' : `; NOT VALID: ${why}`}`,
        threshold: `0 long tasks > ${LONG_TASK_MS} ms with >= ${NOISE_MIN_PER_SEC} msg/s of noise for ${NOISE_SECONDS} s`,
        status: !valid ? 'deferred' : measured.longTasks === 0 ? 'pass' : 'fail',
      });
      console.log(`[okr 1] ${mode}: min ${measured.minFps} p5 ${measured.p5Fps} fps [${measured.fps.join(', ')}]; long tasks ${measured.longTasks}, worst ${Math.round(measured.worstTaskMs)} ms; ${scenario}`);

      expect(valid, why).toBe(true);
      expect(measured.longTasks, `long tasks > ${LONG_TASK_MS} ms`).toBe(0);
      expect(measured.fps.length, '1 s windows measured').toBeGreaterThanOrEqual(NOISE_SECONDS - 1);
      expect(measured.minFps, 'lowest 1 s rAF window').toBeGreaterThanOrEqual(FPS_MIN);
    } finally {
      for (const w of wires) w.close();
      reactorWire.close();
      await web.close();
      await proxy.close();
    }
  });
});
