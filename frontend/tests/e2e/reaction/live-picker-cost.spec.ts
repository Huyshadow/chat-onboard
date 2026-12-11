import { writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { LIVE_SKIP, WireDevice, accountName, addUsers, createGroup, liveEnv, messageRows, okrClient, openLiveDevice, pageNow, pause, readWindow, runId, startLiveWeb, type LiveWeb } from './live';

// What opening the react picker costs the main thread: the bar 5 times, then the full panel 5 times, on a 4x slowed CPU so a cost shows.
// Each phase reports long tasks, the worst task and the worst gap between frames. Numbers go to PICKER_COST_OUT (or test-results/picker-cost.json).
// Run: bash scripts/test-live.sh ui tests/e2e/reaction/live-picker-cost.spec.ts

const live = liveEnv();
const CPU_SLOWDOWN = Number(process.env.PICKER_CPU ?? 4);
/** Messages before the one under test: a long thread is where a page-wide style pass costs. */
const FILLER = Number(process.env.PICKER_FILLER ?? 300);
/** Opens per phase. */
const OPENS = Number(process.env.PICKER_OPENS ?? 5);

test.describe('live: picker cost', () => {
  test.skip(live === null, LIVE_SKIP);

  test('opening the bar and the panel', async () => {
    test.setTimeout(180_000);
    const run = runId();
    const [me, tom, ann] = ['me', 'tom', 'ann'].map((role) => accountName(run, role)) as [string, string, string];
    addUsers(live!, [me, tom, ann]);
    const title = `Picker ${run}`;
    const conv = await createGroup(live!, me, [tom, ann], title);
    const wTom = await WireDevice.connect(live!, tom, `${tom}-wire`);
    let web: LiveWeb | null = null;
    try {
      for (let i = 0; i < FILLER; i++) await wTom.send(conv, `filler ${i} ${run}`);
      const body = `Pick one ${run}`;
      expect((await wTom.send(conv, body))?.server_id).toBeTruthy();
      web = await startLiveWeb(live!, null, process.env.HEADED === '1');
      const dev = await openLiveDevice(web, live!, me, title);
      const page = dev.page;
      const row = messageRows(page).filter({ hasText: body });
      await expect(row).toHaveCount(1, { timeout: 30_000 });
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_SLOWDOWN });
      await pause(1500);

      const gaps = (frames: number[], a: number, b: number) => {
        const f = frames.filter((t) => t >= a && t < b);
        let worst = 0;
        for (let i = 1; i < f.length; i++) worst = Math.max(worst, f[i]! - f[i - 1]!);
        return Math.round(worst);
      };
      // PICKER_TRACE=<file>: the first open of each phase runs under a Chrome trace (<file>-bar.json, <file>-panel.json): the cold start.
      const events: unknown[] = [];
      cdp.on('Tracing.dataCollected', (e: { value: unknown[] }) => { events.push(...e.value); });
      const trace = async (name: string, run: () => Promise<void>) => {
        // PICKER_PROFILE=<file>: a V8 CPU profile of the same first open (<file>-bar.cpuprofile), for the functions behind it.
        if (process.env.PICKER_PROFILE) {
          await cdp.send('Profiler.enable');
          await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
          await cdp.send('Profiler.start');
          await run();
          const { profile } = await cdp.send('Profiler.stop');
          writeFileSync(`${process.env.PICKER_PROFILE}-${name}.cpuprofile`, JSON.stringify(profile));
          return;
        }
        if (!process.env.PICKER_TRACE) return run();
        events.length = 0;
        const done = new Promise<void>((resolve) => cdp.once('Tracing.tracingComplete', () => resolve()));
        await cdp.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline,v8.execute,blink.user_timing', transferMode: 'ReportEvents' });
        await run();
        await cdp.send('Tracing.end');
        await done;
        writeFileSync(`${process.env.PICKER_TRACE}-${name}.json`, JSON.stringify({ traceEvents: events }));
      };
      const phase = async (name: string, panel: boolean) => {
        const start = await pageNow(page);
        const opens: number[] = [];
        for (let i = 0; i < OPENS; i++) {
          opens.push(await pageNow(page));
          const open = async () => {
            await row.hover();
            await row.getByRole('button', { name: 'React to message' }).click();
            const menu = page.getByRole('menu', { name: 'Pick a reaction' });
            await expect(menu).toBeVisible();
            if (panel) await menu.getByRole('button', { name: 'More reacts' }).click();
            await pause(700);
          };
          await (i === 0 ? trace(name, open) : open());
          await page.keyboard.press('Escape');
          await pause(300);
        }
        const end = await pageNow(page);
        const w = await readWindow(page, start, end);
        // Which open (0 to OPENS-1) each long task fell in: one on the first open only is a cold start, not a cost of every open.
        const byOpen = w.probes.longTasks.filter((t) => t.start >= start && t.start < end && t.duration > 50)
          .map((t) => ({ open: opens.filter((o) => o <= t.start).length - 1, ms: Math.round(t.duration) }));
        return { phase: name, byOpen, longTasks: w.longTasks, worstTaskMs: Math.round(w.worstTaskMs), worstFrameGapMs: gaps(w.probes.frames, start, end), minFps: w.minFps };
      };
      const result = { client: okrClient(), filler: FILLER, cpuSlowdown: CPU_SLOWDOWN, phases: [await phase('bar', false), await phase('panel', true)] };
      console.log(JSON.stringify(result));
      writeFileSync(process.env.PICKER_COST_OUT ?? 'test-results/picker-cost.json', JSON.stringify(result, null, 2));
    } finally {
      await web?.close();
      wTom.close();
    }
  });
});
