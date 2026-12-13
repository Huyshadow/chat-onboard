import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from '@playwright/test';
import { clickImpact, perfSamplesInFile, sliceTimesByThread, summarizeRun, type RawRun } from '../../helpers/reaction/bench-measures';
import { LIVE_SKIP, liveEnv, okrClient, pageNow, readWindow, runId } from './live';
import { afterFlingTimeline, captureShots, drive, noiseMode, runBenchNoise, scrollSummary, setupConversation, stormTargetsOnScreen, type Scenario } from './bench/drive';
import { dumpMemory, readInputs, sampleMemory, startTrace } from './bench/probes';

// Renderer benchmark (docs/superpowers/specs/2026-12-06-reaction-renderer-benchmark-design.md): ONE run of one scenario with
// one renderer, in the real chat app on the live stack (KR1 setup), web or desktop (OKR_CLIENT). The runner
// (scripts/bench/renderers.mjs) sets REACTION_* for the app and BENCH_* for this spec, and reads the result.json it writes.
// It never fails on a slow renderer: every number is data; it fails only when the run itself could not be made.
// Run one by hand: BENCH_KIND=thorvg-worker BENCH_SCENARIO=load bash scripts/test-live.sh ui tests/e2e/reaction/renderer-bench.spec.ts

const kind = process.env.BENCH_KIND ?? process.env.REACTION_RENDERER ?? 'thorvg-worker';
const workers = Number(process.env.BENCH_WORKERS ?? process.env.REACTION_WORKERS ?? 2);
const scenario = (process.env.BENCH_SCENARIO ?? 'load') as Scenario;
const repeat = Number(process.env.BENCH_REPEAT ?? 1);
// Long enough for 3+ load cycles (~3.5 s each), so a cached renderer's repeat plays are in the window too.
const SECONDS = Number(process.env.BENCH_SECONDS ?? 12);
const run = process.env.BENCH_RUN ?? 'adhoc';
const id = process.env.BENCH_RUN_ID ?? `${kind}-w${workers}-${okrClient()}-${scenario}-r${repeat}`;
const dir = path.resolve('.run/bench', run, id);
const ASSETS_FORMAT = path.resolve('src/renderer/assets/reactions/.format');

// The page's bench log (src/renderer/features/chat/presentation/reactions/bench-hooks.ts); the e2e tsconfig does not compile renderer sources.
declare global {
  interface Window {
    __reactionBench?: { plays: RawRun['plays'][number][]; events: Record<string, unknown>[]; cache(): unknown; receive?(): unknown; renderer?(): unknown };
  }
}

function write(result: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'result.json'), `${JSON.stringify({ runId: id, kind, workers, target: okrClient(), scenario, repeat, ...result }, null, 2)}\n`);
}

test(`renderer bench: ${kind}, ${workers} workers, ${scenario}, ${okrClient()}`, async () => {
  test.setTimeout(240_000);
  const startedAt = Date.now();
  const format = existsSync(ASSETS_FORMAT) ? readFileSync(ASSETS_FORMAT, 'utf8').trim() : 'none';
  if (format !== 'lottie' && format !== 'sprite') {
    write({ status: 'skipped', reason: `no lottie assets (format ${format}): pnpm assets:reactions --format sprite`, startedAt, durationMs: 0 });
    return;
  }
  const env = liveEnv();
  if (!env) {
    write({ status: 'skipped', reason: LIVE_SKIP, startedAt, durationMs: 0 });
    return;
  }
  const chat = await setupConversation(env, runId());
  try {
    const { page, msg } = chat;
    // BENCH_CPU_THROTTLE=4: Chrome's slow-device emulation (DevTools CPU throttling) on the page, for the whole window.
    const throttle = Number(process.env.BENCH_CPU_THROTTLE ?? 1);
    if (throttle > 1) {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
    }
    // What draws the page: a GPU (Metal on this Mac) or SwiftShader, Chromium's software GL, which runs on the CPU (headless default).
    const gpu = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2') ?? document.createElement('canvas').getContext('webgl');
      const info = gl?.getExtension('WEBGL_debug_renderer_info');
      return gl ? String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) : 'no WebGL';
    });
    const trace = await startTrace(page);
    // One instant on both clocks: the mark shows in the trace (µs) and its performance.now() is returned (ms).
    const markPage = await page.evaluate(() => { performance.mark('bench-clock'); return performance.now(); });
    const start = await pageNow(page);
    const wallStart = Date.now();
    const memory: RawRun['memory'] = [];
    const sampler = setInterval(() => { void sampleMemory(page).then((m) => memory.push(m), () => undefined); }, 1_000);
    const [noise, driven] = await Promise.all([
      runBenchNoise(chat, SECONDS, `bench-${id}`),
      drive(page, msg, scenario, SECONDS),
    ]);
    clearInterval(sampler);
    const targetsOnScreen = noiseMode() === 'storm' ? await stormTargetsOnScreen(page) : null;
    // A run whose every load cycle failed did not play what its scenario says: it is not a result (its numbers stay out of the medians).
    if (scenario !== 'idle' && driven.cycles > 0 && driven.failed >= driven.cycles) throw new Error(`every load cycle failed (${driven.failed} of ${driven.cycles})`);
    memory.push(await sampleMemory(page));
    const end = await pageNow(page);
    const wallEnd = Date.now();
    const traced = await trace.stop();
    // After the trace: a dump of every process and worker heap, so its own cost stays out of the window's numbers.
    const memoryDump = await dumpMemory(page);
    const markTrace = traced?.events.find((e) => e.name === 'bench-clock' && e.ts !== undefined)?.ts;
    const raf = await readWindow(page, start, end);
    const bench = await page.evaluate(() => {
      const b = window.__reactionBench;
      return { plays: b?.plays ?? [], events: b?.events ?? [], cache: b?.cache() ?? null, receive: b?.receive?.() ?? null, renderer: b?.renderer?.() ?? null };
    });
    const runIdObs = process.env.OKR_RUN_ID;
    const obsFile = runIdObs ? path.resolve('.run/observe/runs', `${runIdObs}.ndjson`) : '';
    const raw: RawRun = {
      target: okrClient(), fps: raf.fps, longTasks: raf.longTasks,
      plays: bench.plays.filter((p) => p.at >= start && p.at <= end),
      inputs: await readInputs(page, start, end),
      trace: traced ? { events: traced.events, from: traced.startUs, to: traced.endUs } : null,
      memory,
      memoryDump,
      perf: obsFile && existsSync(obsFile) ? perfSamplesInFile(obsFile, wallStart, wallEnd) : [],
      interact: bench.events.filter((e) => Number(e.at) >= start && Number(e.at) <= end),
      cache: bench.cache,
      ...(markTrace !== undefined && { markUs: { trace: markTrace, page: markPage } }),
    };
    const { measures, missing } = summarizeRun(raw);
    mkdirSync(dir, { recursive: true });
    // After the window and after every reading: the screenshots cannot touch the numbers.
    const shots = await captureShots(page, msg(), dir);
    // BENCH_TRACE_THREADS=1: where each named thread's time went, by slice name (not nested-aware: a parent and its children both count).
    if (process.env.BENCH_TRACE_THREADS === '1' && traced) writeFileSync(path.join(dir, 'thread-slices.json'), JSON.stringify(sliceTimesByThread(traced.events), null, 1));
    writeFileSync(path.join(dir, 'raw-plays.json'), JSON.stringify(raw.plays.map((p) => ({ ...p, result: { ...p.result, frameTimes: undefined } }))));
    write({
      status: 'ok', startedAt, durationMs: Date.now() - startedAt, measures, missing,
      shots,
      conditions: { noise: noiseMode(), cpuThrottle: throttle, gpu, receivePlay: process.env.REACTION_RECEIVE_PLAY ?? 'trailing', receiveLimit: process.env.REACTION_RECEIVE_LIMIT ?? '1', receiveLatest: process.env.REACTION_RECEIVE_LATEST ?? '1', workersMax: process.env.REACTION_WORKERS_MAX ?? '4', receiveCooldownMs: process.env.REACTION_RECEIVE_COOLDOWN_MS ?? '2000', scrollRules: process.env.REACTION_SCROLL_RULES ?? '1', adaptiveRest: process.env.REACTION_ADAPTIVE_REST ?? '1', countBump: process.env.REACTION_COUNT_BUMP ?? '1', startStaggerMs: process.env.REACTION_START_STAGGER_MS ?? '80', workerClock: process.env.REACTION_WORKER_CLOCK ?? 'raf' },
      // storm: the page's received plays (lib/reaction-anim/core/receive-budget.ts): started, dropped (share full), the most at once.
      receive: bench.receive,
      // The renderer's pool: workers now and at its largest (REACTION_WORKERS_MAX above REACTION_WORKERS grows it under load).
      renderer: bench.renderer,
      // click: worker tick gaps, dropped frames and main-thread work right after each click vs away from clicks.
      ...(scenario === 'click' && { click: traced ? clickImpact(traced.events, { from: traced.startUs, to: traced.endUs }) : null }),
      ...(targetsOnScreen !== null && { storm: { targets: chat.targets.length, targetsOnScreen } }),
      // scroll: frames per phase and the received plays that started in each (raw.plays carry their start on the same clock).
      ...(driven.scroll && { scroll: scrollSummary(driven.scroll, raw.plays), afterFling: afterFlingTimeline(driven.scroll, raw.plays), scrollPhases: driven.scroll }),
      scenarioRun: { seconds: SECONDS, cycles: driven.cycles, failedActions: driven.failed, noisePerSec: noise.perSec, plays: raw.plays.length, inputs: raw.inputs.length, reactions: noise.reactions },
    });
  } catch (error) {
    write({ status: 'failed', reason: error instanceof Error ? error.message.split('\n')[0] : String(error), startedAt, durationMs: Date.now() - startedAt });
    throw error;
  } finally {
    await chat.close();
  }
});
