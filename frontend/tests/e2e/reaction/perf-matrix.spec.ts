import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { createServer } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium, expect, test, type Browser, type BrowserContext, type CDPSession, type Page, type Route } from '@playwright/test';
import { startWebServer } from '../../../scripts/web/server';
import { parseServerList } from '../../../scripts/web/relay';
import { parseReactionConfig } from '../../../src/shared/reaction-config';
import { busyByThread, presentedFrames, type TraceEvent } from '../../helpers/reaction/bench-measures';
import { percentile } from '../../helpers/reaction/stats';
import { signInWeb, webOptions } from '../../helpers/web-accounts';
import { addUsers, createGroup, liveEnv, LIVE_SKIP, LONG_TASK_MS, messageWith, openBar as openBarFast, barStill, readLog, runId, WireDevice, type LiveEnv } from './live';
import { startGate, type Gate } from './live-o2o';
import { installProbes, readProbes } from './probes';
import { dumpMemory, installEventTiming, readInputs, startTrace } from './bench/probes';
import { stormReacts, stormTargetsOnScreen } from './bench/drive';

// The perf matrix (bench/bench.mjs at the repo root): ONE cell, in real Google Chrome, headed (a headless Chromium draws with
// SwiftShader on the CPU and reports optimistic FPS), on the live stack of `scripts/test-live.sh perf`. The runner sets
// REACTION_RENDERER for the web server and PERF_CELL / PERF_OUT for this spec, and reads the JSON it writes.
//   page cell: baseline (idle CPU/heap/RSS), smooth (FPS, pacing, long tasks, main ms/frame, CPU), scale (N plays at once),
//              leak (play/destroy loop), tap (tap -> first frame, Event Timing); one renderer, one CPU profile
//   sync cell: 1 sender + 2 receivers, N reactions at hz through the real picker -> E2E latency, lost/dup/order, bytes;
//              then a receiver offline and the sender offline -> recovery time
// It never fails on a slow number: every number is data. It fails only when the run itself could not be made.

interface Cell {
  mode: 'page' | 'sync';
  renderer: string;
  profile: string;
  cpu: number;
  run: number;
  scenarios: string[];
  channel: string;
  idleSec: number;
  smoothN: number;
  smoothSec: number;
  scaleN: number[];
  scaleSec: number;
  leakPlays: number;
  tapSamples: number;
  syncCount: number;
  syncHz: number;
  offlineSec: number;
  offlineCount: number;
  /** lab: the older renderer bench's workload (one clip, its size, the page's DPR) at each of labN plays, labSec each. */
  labN: number[];
  labSec: number;
  labPx: number;
  labKey: string;
  labFile: string;
  /** The page's devicePixelRatio (a lab cell's DPR 2); 1 when absent. */
  dpr?: number;
  /** storm: stormDevices other members react on stormTargets of the viewer's own messages at stormHz each, for stormSec. */
  stormSec: number;
  stormTargets: number;
  stormDevices: number;
  stormHz: number;
}

const cell = JSON.parse(process.env.PERF_CELL ?? '{}') as Cell;
const out = process.env.PERF_OUT ?? path.resolve('.run/perf/adhoc.json');
const ASSETS_DIR = '.run/web-chat/client';
const HTTP_TO_CORE = /\/api\/(difference|history|reacts|media)/;
const VIEWPORT = { width: 1280, height: 900 };

// The page's hook (src/renderer/lib/reaction-anim/bench/bench-api.ts); the e2e tsconfig does not compile renderer sources.
interface PlayResultLite { outcome: string; frames: number; ms: number }
interface PageBench {
  ready: Promise<void>;
  trigger(o: { id: string; label?: string }): Promise<number>;
  triggers: { id: string; t: number }[];
  received: { id: string; t: number; conv: number; msg: number; rev: number; counts: Record<string, number> }[];
  setOffline(off: boolean): Promise<void>;
  wasmBytes(): Promise<number>;
  playAndDestroy(): Promise<boolean>;
  playMany(n: number, ms: number, o?: { px?: number; key?: string; file?: string }): Promise<{ asked: number; started: number; refused: number; start: number; end: number; results: PlayResultLite[]; stats: Record<string, unknown> }>;
  plays: { at: number; file: string; size: string }[];
  taps: { down: number; feedback: number | null }[];
}
declare global {
  interface Window { __bench?: PageBench; __benchNet?: (off: boolean) => Promise<void> }
}

const r1 = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);
const r2 = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);
const pct = (xs: number[], p: number) => (xs.length > 0 ? r1(percentile(xs, p)) : null);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const MB = 1_048_576;

// ---- the browser and a device on the live stack ----

interface Device {
  user: string;
  context: BrowserContext;
  page: Page;
  cdp: CDPSession;
  gate: Gate;
  /** Bytes of every GET /api/reacts/log response this device read. */
  pullBytes: () => number;
  close(): Promise<void>;
}

async function launch(): Promise<Browser> {
  // Real Chrome with the Mac's GPU; nothing of a hidden or covered window may slow its timers or frames (three devices side by side).
  return chromium.launch({
    channel: cell.channel || 'chrome', headless: false,
    args: ['--enable-gpu', '--ignore-gpu-blocklist', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
  });
}

const freePort = () => new Promise<number>((resolve, reject) => {
  const srv = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const { port } = srv.address() as { port: number };
    srv.close(() => resolve(port));
  });
});

/** PERF_TUNNEL=1: a Cloudflare quick tunnel in front of the device's bridge (as `pnpm web:tunnel`), so the page reaches it
 * over the internet instead of loopback. Resolves once the hostname resolves on this Mac and the page answers through it. */
async function startTunnel(port: number): Promise<{ url: string; proc: ChildProcess }> {
  const proc = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], { stdio: ['ignore', 'ignore', 'pipe'] });
  const url = await new Promise<string>((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(new Error(`cloudflared gave no URL:\n${log}`)), 30_000);
    proc.stderr!.on('data', (b: Buffer) => {
      log += b.toString();
      const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(log);
      if (m) { clearTimeout(timer); resolve(m[0]); }
    });
  });
  return { url, proc };
}

async function tunnelReady(url: string): Promise<void> {
  for (let i = 0; i < 90; i++) {
    try {
      await lookup(new URL(url).hostname);
      if ((await fetch(url, { signal: AbortSignal.timeout(5_000) })).ok) return;
    } catch { /* not yet */ }
    await pause(1_000);
  }
  throw new Error(`${url} did not answer through the tunnel`);
}

/** Signs `user` in on a new device of its own (own bridge, own TCP gate to the chat server), on `?bench=1`, with `title` open. */
async function openDevice(browser: Browser, live: LiveEnv, user: string, title: string): Promise<Device> {
  const gate = await startGate(live.server);
  const options = webOptions(live.server, path.resolve(ASSETS_DIR));
  const port = process.env.PERF_TUNNEL === '1' ? await freePort() : undefined;
  const tunnel = port === undefined ? null : await startTunnel(port);
  const bridge = await startWebServer({ ...options, reaction: parseReactionConfig(process.env), chatServers: parseServerList(gate.address), port, publicUrl: tunnel?.url });
  if (tunnel) await tunnelReady(tunnel.url);
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: cell.dpr ?? 1 });
  await installProbes(context);
  await installEventTiming(context);
  const page = await context.newPage();
  let pulled = 0;
  context.on('requestfinished', (req) => {
    if (new URL(req.url()).pathname !== '/api/reacts/log') return;
    void req.response().then((res) => res?.body()).then((b) => { pulled += b?.length ?? 0; }, () => undefined);
  });
  const block = async (route: Route) => { await route.abort('internetdisconnected'); };
  // __bench.setOffline(off) calls this: the device's socket is cut at its gate and its HTTP calls to the core fail.
  await page.exposeFunction('__benchNet', async (off: boolean) => {
    if (off) { gate.cut(); await context.route(HTTP_TO_CORE, block); } else { await context.unroute(HTTP_TO_CORE, block); gate.restore(); }
  });
  const url = new URL(tunnel?.url ?? bridge.url);
  url.searchParams.set('bench', '1');
  await page.goto(url.toString());
  await signInWeb(page, user, live.password);
  await expect(page.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
  await page.getByRole('button', { name: new RegExp(`^${title}\\b`) }).click({ timeout: 30_000 });
  await page.waitForFunction(() => window.__bench !== undefined, undefined, { timeout: 30_000 });
  await page.evaluate(() => window.__bench!.ready);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  return {
    user, context, page, cdp, gate, pullBytes: () => pulled,
    close: async () => { await context.close().catch(() => undefined); await bridge.close(); await gate.close(); tunnel?.proc.kill(); },
  };
}

// ---- process CPU and memory (browser-wide CDP + ps) ----

interface Proc { id: number; type: string; cpuTime: number }
async function processes(browserCdp: CDPSession): Promise<Proc[]> {
  const info = (await browserCdp.send('SystemInfo.getProcessInfo')) as { processInfo: Proc[] };
  return info.processInfo;
}
/** CPU % of one core per process type over a window, and the renderer that worked the most in it (the page's). */
function cpuBetween(a: Proc[], b: Proc[], seconds: number): { rendererPct: number; gpuPct: number; rendererPid: number | null; gpuPid: number | null } {
  const before = new Map(a.map((p) => [p.id, p.cpuTime]));
  let rendererPid: number | null = null;
  let best = -1;
  let gpu = 0;
  let gpuPid: number | null = null;
  for (const p of b) {
    const d = p.cpuTime - (before.get(p.id) ?? p.cpuTime);
    if (p.type === 'renderer' && d > best) { best = d; rendererPid = p.id; }
    if (p.type === 'GPU' || p.type === 'gpu-process') { gpu += d; gpuPid = p.id; }
  }
  return { rendererPct: r1((Math.max(0, best) / seconds) * 100) ?? 0, gpuPct: r1((gpu / seconds) * 100) ?? 0, rendererPid, gpuPid };
}
function rssMb(pids: (number | null)[]): number | null {
  const list = pids.filter((p): p is number => p !== null);
  if (list.length === 0) return null;
  try {
    const kb = execFileSync('ps', ['-o', 'rss=', '-p', list.join(',')], { encoding: 'utf8' }).split('\n').map(Number).filter((n) => n > 0);
    return r1(kb.reduce((s, n) => s + n, 0) / 1024);
  } catch {
    return null;
  }
}
/** Samples the RSS of `pids` every 250 ms until stopped; returns the peak. */
function rssPeak(pids: () => (number | null)[]): { stop(): number | null } {
  let peak: number | null = null;
  const t = setInterval(() => { const v = rssMb(pids()); if (v !== null && (peak === null || v > peak)) peak = v; }, 250);
  return { stop: () => { clearInterval(t); return peak; } };
}

async function metrics(cdp: CDPSession): Promise<Record<string, number>> {
  const { metrics: list } = await cdp.send('Performance.getMetrics');
  return Object.fromEntries(list.map((m) => [m.name, m.value]));
}

// ---- frames ----

interface FrameStats { pageFps: number | null; p50Ms: number | null; p95Ms: number | null; p99Ms: number | null; maxMs: number | null; stdevMs: number | null; janky: number; rafDropped: number; longTasks: number; longTaskMs: number; worstTaskMs: number }
async function framesIn(page: Page, start: number, end: number, vsyncMs: number): Promise<FrameStats> {
  const probes = await readProbes(page);
  const ts = probes.frames.filter((t) => t >= start && t < end);
  const d = ts.slice(1).map((t, i) => t - ts[i]!);
  const mean = d.length > 0 ? d.reduce((s, x) => s + x, 0) / d.length : 0;
  const stdev = d.length > 0 ? Math.sqrt(d.reduce((s, x) => s + (x - mean) ** 2, 0) / d.length) : null;
  const tasks = probes.longTasks.filter((t) => t.start >= start && t.start < end && t.duration > LONG_TASK_MS);
  return {
    pageFps: r1(ts.length / ((end - start) / 1000)),
    p50Ms: pct(d, 50), p95Ms: pct(d, 95), p99Ms: pct(d, 99), maxMs: r1(d.length > 0 ? Math.max(...d) : null), stdevMs: r2(stdev),
    // A gap past 1.5 vsync is a missed frame; rafDropped counts the vsyncs it skipped.
    janky: d.filter((x) => x > vsyncMs * 1.5).length,
    rafDropped: d.reduce((s, x) => s + Math.max(0, Math.round(x / vsyncMs) - 1), 0),
    longTasks: tasks.length, longTaskMs: Math.round(tasks.reduce((s, t) => s + t.duration, 0)), worstTaskMs: Math.round(tasks.reduce((m, t) => Math.max(m, t.duration), 0)),
  };
}

/** The trace window between two user-timing marks (µs), or the whole trace when a mark is missing. */
function markWindow(events: TraceEvent[], from: string, to: string, whole: { startUs: number; endUs: number }) {
  const at = (name: string) => events.find((e) => e.name === name && e.ts !== undefined)?.ts;
  const a = at(from);
  const b = at(to);
  return a !== undefined && b !== undefined && b > a ? { from: a, to: b, marked: true } : { from: whole.startUs, to: whole.endUs, marked: false };
}

/** When the display compositor drew and swapped a frame in `w` (trace µs -> ms): one per frame on screen, whatever made it, worker
 * OffscreenCanvas frames included. The page's PipelineReporter misses those: a worker's canvas reaches viz without the page's cc
 * (Chrome 159 trace, 18 Dec: 60 DrawAndSwap/s and 0 page frames for a worker-only animation). */
function displayFrames(events: TraceEvent[], w: { from: number; to: number }): number[] {
  return events.filter((e) => e.name === 'Display::DrawAndSwap' && e.ph === 'X' && e.ts !== undefined && e.ts >= w.from && e.ts < w.to)
    .map((e) => e.ts! / 1000).sort((x, y) => x - y);
}

type PlayManyResult = Awaited<ReturnType<PageBench['playMany']>>;

/** n plays at once for `seconds`, with a Chrome trace, rAF probes, process CPU and RSS around it. `act` replaces the plays with another
 * load (the storm: other devices' taps); it marks `start`/`end` in the page itself. `o` is playMany's (lab: clip, size). */
async function animate(dev: Device, browserCdp: CDPSession, n: number, seconds: number, vsyncMs: number, tag: string,
  o?: { px?: number; key?: string; file?: string }, act?: (startMark: string, endMark: string) => Promise<PlayManyResult>) {
  const trace = await startTrace(dev.page);
  const p0 = await processes(browserCdp);
  const m0 = await metrics(dev.cdp);
  let pids: (number | null)[] = [];
  const peak = rssPeak(() => pids);
  const startMark = `bench:${tag}:start`;
  const endMark = `bench:${tag}:end`;
  // The renderer pid is known after the first CPU read; the RSS sampler picks it up from then on.
  const pidProbe = setTimeout(() => { void processes(browserCdp).then((p) => { const c = cpuBetween(p0, p, 1); pids = [c.rendererPid, c.gpuPid]; }, () => undefined); }, 1000);
  const wall0 = Date.now();
  const run = act ? await act(startMark, endMark) : await dev.page.evaluate(async ([count, ms, s, e, opts]) => {
    performance.mark(s);
    const r = await window.__bench!.playMany(count, ms, opts);
    performance.mark(e);
    return r;
  }, [n, seconds * 1000, startMark, endMark, o ?? {}] as const);
  const wall = (Date.now() - wall0) / 1000;
  clearTimeout(pidProbe);
  const p1 = await processes(browserCdp);
  const m1 = await metrics(dev.cdp);
  const peakRss = peak.stop();
  const cpu = cpuBetween(p0, p1, wall);
  const tr = await trace.stop();
  const frames = await framesIn(dev.page, run.start, run.end, vsyncMs);
  let busy: ReturnType<typeof busyByThread> | null = null;
  let presented: ReturnType<typeof presentedFrames> = null;
  let marked = false;
  let gaps: number[] = [];
  let swaps: number | null = null;
  let windowS = seconds;
  if (tr) {
    const w = markWindow(tr.events, startMark, endMark, tr);
    marked = w.marked;
    windowS = (w.to - w.from) / 1e6;
    busy = busyByThread(tr.events, w);
    presented = presentedFrames(tr.events, w);
    const shown = displayFrames(tr.events, w);
    swaps = shown.length;
    gaps = shown.slice(1).map((t, i) => t - shown[i]!);
  }
  const missed = gaps.reduce((x, g) => x + Math.max(0, Math.round(g / vsyncMs) - 1), 0);
  const played = run.results.filter((x) => x.frames > 0 && x.ms > 0);
  const animFps = played.length > 0 ? played.reduce((s, x) => s + (x.frames / x.ms) * 1000, 0) / played.length : null;
  const taskMs = ((m1.TaskDuration ?? 0) - (m0.TaskDuration ?? 0)) * 1000;
  const mainMsPerS = busy?.mainMsPerS ?? null;
  const fps = frames.pageFps ?? 0;
  return {
    n, seconds, started: run.started, refused: run.refused, stats: run.stats, outcomes: run.results.map((x) => x.outcome).reduce<Record<string, number>>((a, o) => ({ ...a, [o]: (a[o] ?? 0) + 1 }), {}),
    animFps: r1(animFps), ...frames,
    // The page's own compositor frames (PipelineReporter): main-thread content only.
    pageCcPresented: presented?.presented ?? null, pageCcDropped: presented?.dropped ?? null,
    // What reached the screen (Display::DrawAndSwap): presented FPS, and the vsyncs missed between two of them while playing.
    presented: swaps, presentedFps: swaps !== null && windowS > 0 ? r1(swaps / windowS) : null,
    displayDropped: missed, droppedPct: swaps ? r1((missed / (swaps + missed)) * 100) : null,
    presentedGapP50Ms: pct(gaps, 50), presentedGapP95Ms: pct(gaps, 95), presentedGapP99Ms: pct(gaps, 99), presentedGapMaxMs: r1(gaps.length > 0 ? Math.max(...gaps) : null),
    presentedGapOver2Vsync: gaps.filter((g) => g > vsyncMs * 2).length,
    traceMarked: marked,
    mainMsPerS, workerMsPerS: busy?.workerMsPerS ?? null, gpuMsPerS: busy?.gpuMsPerS ?? null,
    // Main ms/frame: the main thread's busy time (trace) per frame it produced; mainTaskMsPerFrame is CDP TaskDuration's (no trace).
    mainMsPerFrame: mainMsPerS !== null && fps > 0 ? r2(mainMsPerS / fps) : null,
    mainTaskMsPerFrame: fps > 0 ? r2(taskMs / wall / fps) : null,
    cpuRendererPct: cpu.rendererPct, cpuGpuPct: cpu.gpuPct,
    // CPU outside the main thread: the renderer process's CPU minus its main thread's busy time (workers, compositor, raster, IO).
    cpuOffMainPct: mainMsPerS !== null ? r1(cpu.rendererPct - mainMsPerS / 10) : null,
    peakRssMb: peakRss, rendererPid: cpu.rendererPid, gpuPid: cpu.gpuPid,
  };
}

async function memory(dev: Device, pids: (number | null)[], gc: boolean) {
  if (gc) await dev.cdp.send('HeapProfiler.collectGarbage').catch(() => undefined);
  const m = await metrics(dev.cdp);
  const dom = await dev.cdp.send('Memory.getDOMCounters').catch(() => null) as { documents: number; nodes: number; jsEventListeners: number } | null;
  const wasm = await dev.page.evaluate(() => window.__bench!.wasmBytes());
  const canvases = await dev.page.evaluate(() => document.querySelectorAll('canvas').length);
  return {
    heapMb: r1((m.JSHeapUsedSize ?? 0) / MB), wasmMb: r2(wasm / MB), rssMb: rssMb(pids),
    domNodes: dom?.nodes ?? m.Nodes ?? null, listeners: dom?.jsEventListeners ?? m.JSEventListeners ?? null, documents: dom?.documents ?? null, canvases,
  };
}

async function envOf(page: Page, browser: Browser) {
  const gpu = await page.evaluate(() => {
    try {
      const gl = document.createElement('canvas').getContext('webgl');
      const ext = gl?.getExtension('WEBGL_debug_renderer_info');
      return ext && gl ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : null;
    } catch { return null; }
  });
  // The display's refresh: the median rAF gap over a quiet second.
  const refresh = await page.evaluate(() => new Promise<number>((resolve) => {
    const t: number[] = [];
    const tick = (x: number) => { t.push(x); if (t.length < 90) requestAnimationFrame(tick); else { const d = t.slice(1).map((v, i) => v - t[i]!).sort((a, b) => a - b); resolve(d[Math.floor(d.length / 2)]!); } };
    requestAnimationFrame(tick);
  }));
  return {
    chrome: browser.version(), gpu, refreshHz: Math.round(1000 / refresh), vsyncMs: r2(refresh),
        // No data-reaction-power: REACTION_POWER_LADDER is off (the default), and the page always plays at full.
    dpr: await page.evaluate(() => devicePixelRatio), power: await page.evaluate(() => document.documentElement.dataset.reactionPower ?? 'full (ladder off)'),
    powerWhy: await page.evaluate(() => document.documentElement.dataset.reactionPowerWhy ?? null),
    cores: (await import('node:os')).cpus().length, cpuModel: (await import('node:os')).cpus()[0]?.model ?? null,
  };
}

function write(result: object): void {
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify({ cell, ...result }, null, 2)}\n`);
}

// ---- the page cell ----

async function pageCell(live: LiveEnv, browser: Browser) {
  const run = runId();
  const viewer = `pv-${run}`;
  const other = `po-${run}`;
  const third = `pt-${run}`;
  const title = `perf-${run}`;
  // A group needs two members besides its owner. storm: stormDevices more members, the ones that flood the viewer's messages.
  const storming = cell.scenarios.includes('storm');
  const noisy = storming ? Array.from({ length: cell.stormDevices }, (_, i) => `pn${i}-${run}`) : [];
  addUsers(live, [viewer, other, third, ...noisy]);
  const conv = await createGroup(live, viewer, [other, third, ...noisy], title);
  const wire = await WireDevice.connect(live, other, 'seed');
  await wire.send(conv, `perf target ${run}`);
  wire.close();
  // storm: the viewer's own messages (only the author's page plays received taps), written from a second device of the viewer,
  // last in the chat so they sit on screen at the bottom.
  const targets: number[] = [];
  if (storming) {
    const own = await WireDevice.connect(live, viewer, 'storm');
    for (let i = 0; i < cell.stormTargets; i += 1) {
      const sent = await own.send(conv, `storm target ${i}`);
      if (sent?.server_id) targets.push(sent.server_id);
    }
    own.close();
  }
  const dev = await openDevice(browser, live, viewer, title);
  const browserCdp = await browser.newBrowserCDPSession();
  const env = await envOf(dev.page, browser);
  const vsync = env.vsyncMs ?? 1000 / 60;
  // The mid-mobile profile: Chrome's CPU throttling on the page (measured below whether the workers slow down too).
  if (cell.cpu > 1) await dev.cdp.send('Emulation.setCPUThrottlingRate', { rate: cell.cpu });
  await pause(3_000);
  const result: Record<string, unknown> = { env: { ...env, cpuThrottle: cell.cpu } };
  let pids: (number | null)[] = [];

  if (cell.scenarios.includes('baseline')) {
    const p0 = await processes(browserCdp);
    const t0 = await dev.page.evaluate(() => performance.now());
    await pause(cell.idleSec * 1000);
    const t1 = await dev.page.evaluate(() => performance.now());
    const cpu = cpuBetween(p0, await processes(browserCdp), cell.idleSec);
    pids = [cpu.rendererPid, cpu.gpuPid];
    const frames = await framesIn(dev.page, t0, t1, vsync);
    const mem = await memory(dev, pids, false);
    const dump = await dumpMemory(dev.page);
    result.baseline = { seconds: cell.idleSec, cpuRendererPct: cpu.rendererPct, cpuGpuPct: cpu.gpuPct, longTasks: frames.longTasks, pageFps: frames.pageFps, ...mem, dump };
  }
  if (cell.scenarios.includes('smooth')) {
    const s = await animate(dev, browserCdp, cell.smoothN, cell.smoothSec, vsync, 'smooth');
    pids = [s.rendererPid, s.gpuPid];
    const mem = await memory(dev, pids, false);
    const dump = await dumpMemory(dev.page);
    result.smooth = { ...s, after: mem, dump };
  }
  if (cell.scenarios.includes('scale')) {
    const rows = [];
    for (const n of cell.scaleN) {
      await pause(1_500);
      rows.push(await animate(dev, browserCdp, n, cell.scaleSec, vsync, `scale${n}`));
    }
    result.scale = rows;
  }
  if (cell.scenarios.includes('leak')) {
    await pause(1_000);
    const before = await memory(dev, pids, true);
    const loop = async (count: number) => dev.page.evaluate(async (c) => {
      let ok = 0;
      for (let i = 0; i < c; i++) if (await window.__bench!.playAndDestroy()) ok++;
      return ok;
    }, count);
    const half = Math.floor(cell.leakPlays / 2);
    const ok1 = await loop(half);
    await pause(1_000);
    const mid = await memory(dev, pids, true);
    const ok2 = await loop(cell.leakPlays - half);
    await pause(2_000);
    const after = await memory(dev, pids, true);
    const dumpAfter = await dumpMemory(dev.page);
    result.leak = { plays: cell.leakPlays, ok: ok1 + ok2, before, mid, after, dumpAfter };
  }
  if (cell.scenarios.includes('lab')) {
    // The older renderer bench's workload (research_notes/2026-11-23-lottie-renderer-benchmark.md): one clip, 64 px, DPR 2.
    const rows = [];
    for (const n of cell.labN) {
      await pause(1_500);
      rows.push(await animate(dev, browserCdp, n, cell.labSec, vsync, `lab${n}`, { px: cell.labPx, key: cell.labKey, file: cell.labFile }));
    }
    result.lab = { px: cell.labPx, key: cell.labKey, file: cell.labFile, dpr: cell.dpr ?? 1, rows };
  }
  if (storming) {
    // The page fills the screen's free area (as the storm bench's headed web run), so what is measured is what a person sees.
    const area = await dev.page.evaluate(() => ({ width: screen.availWidth, height: screen.availHeight - 90 }));
    await dev.page.setViewportSize(area).catch(() => undefined);
    await expect(dev.page.getByRole('log', { name: 'Messages' })).toContainText(`storm target ${cell.stormTargets - 1}`, { timeout: 30_000 });
    await pause(2_000);
    const onScreen = await stormTargetsOnScreen(dev.page);
    const wires = await Promise.all(noisy.map((u) => WireDevice.connect(live, u, 'noise')));
    let noise: Awaited<ReturnType<typeof stormReacts>> | null = null;
    const playsBefore = await dev.page.evaluate(() => window.__bench!.plays.length);
    // Pass 1: CPU, frames and RSS over the storm (no memory dump inside it: a dump costs CPU and would show in the numbers).
    const s = await animate(dev, browserCdp, 0, cell.stormSec, vsync, 'storm', undefined, async (startMark, endMark) => {
      const start = await dev.page.evaluate((m) => { performance.mark(m); return performance.now(); }, startMark);
      noise = await stormReacts(wires, conv, targets, cell.stormHz, cell.stormSec);
      const end = await dev.page.evaluate((m) => { performance.mark(m); return performance.now(); }, endMark);
      return { asked: 0, started: 0, refused: 0, start, end, results: [], stats: {} };
    });
    const plays = await dev.page.evaluate((n) => window.__bench!.plays.slice(n).length, playsBefore);
    pids = [s.rendererPid, s.gpuPid];
    // Pass 2: the same storm again, a footprint dump every 3 s inside it; the largest is the storm's footprint.
    await pause(3_000);
    const dumps: Awaited<ReturnType<typeof dumpMemory>>[] = [];
    const sampler = (async () => { for (let i = 0; i < Math.floor(cell.stormSec / 3); i += 1) { await pause(3_000); dumps.push(await dumpMemory(dev.page)); } })();
    await stormReacts(wires, conv, targets, cell.stormHz, cell.stormSec);
    await sampler;
    for (const w of wires) w.close();
    await pause(2_000);
    const dumpAfter = await dumpMemory(dev.page);
    const fp = (d: Awaited<ReturnType<typeof dumpMemory>>) => (d as { footprintMb?: number } | null)?.footprintMb ?? null;
    const peak = dumps.reduce<typeof dumps[number] | null>((best, d) => ((fp(d) ?? -1) > (fp(best) ?? -1) ? d : best), null);
    result.storm = { ...s, targets: targets.length, targetsOnScreen: onScreen, devices: noisy.length, hz: cell.stormHz, noise, playsStarted: plays,
      dumpPeak: peak, dumps, dumpAfter, after: await memory(dev, pids, false) };
  }
  if (cell.scenarios.includes('tap')) {
    const msg = messageWith(dev.page, `perf target ${run}`);
    // A throttled CPU (DevTools ×20) draws the bar long after openBar's 5 s: wait for it in proportion.
    const slow = Math.max(1, cell.cpu / 2);
    const openBar = (page: Page, m: typeof msg) => openBarFast(page, m).catch(async () => {
      const menu = m.getByRole('menu', { name: 'Pick a reaction' });
      if (!(await menu.isVisible())) await m.getByRole('button', { name: 'React to message' }).click({ timeout: 5_000 * slow, force: true });
      await expect(menu).toBeVisible({ timeout: 5_000 * slow });
    });
    await openBar(dev.page, msg);
    await barStill(dev.page);
    const labels = ['Like', 'Heart', 'Haha', 'Wow', 'Sad', 'Angry'];
    const samples: { down: number; feedback: number | null; ms: number | null; label: string }[] = [];
    for (let i = 0; i < cell.tapSamples; i++) {
      const label = labels[i % labels.length]!;
      const menu = dev.page.getByRole('menu', { name: 'Pick a reaction' });
      if (!(await menu.isVisible())) { await openBar(dev.page, msg); }
      await barStill(dev.page);
      const box = await menu.getByRole('menuitem', { name: label, exact: true }).boundingBox();
      if (!box) throw new Error(`tap ${i}: ${label} has no box`);
      const before = await dev.page.evaluate(() => window.__bench!.taps.length);
      // A real (trusted) click: Event Timing only reports trusted input.
      await dev.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await dev.page.waitForFunction((n) => { const t = window.__bench!.taps; return t.length > n && t[t.length - 1]!.feedback !== null; }, before, { timeout: 3_000 * slow }).catch(() => undefined);
      const tap = await dev.page.evaluate((n) => window.__bench!.taps[n] ?? null, before);
      samples.push({ down: tap?.down ?? 0, feedback: tap?.feedback ?? null, ms: tap && tap.feedback !== null ? r1(tap.feedback - tap.down) : null, label });
      // The play runs out and the bar settles before the next tap (a person's pace, ~1 tap/1.5 s).
      await pause(1_500);
    }
    const from = Math.min(...samples.map((s) => s.down)) - 50;
    const to = Math.max(...samples.map((s) => s.down)) + 1_000;
    const inputs = await readInputs(dev.page, from, to);
    // Event Timing reports only entries of 16 ms or more: a tap with none is counted as 16 ms (an upper bound), and said so.
    const perTap = samples.map((s) => {
      const near = inputs.filter((x) => Math.abs(x.at - s.down) < 30 && ['pointerdown', 'pointerup', 'click', 'mousedown', 'mouseup'].includes(x.type));
      return near.length > 0 ? Math.max(...near.map((x) => x.duration)) : null;
    });
    const timed = samples.flatMap((s) => (s.ms === null ? [] : [s.ms]));
    const et = perTap.map((x) => x ?? 16);
    result.tap = {
      samples: samples.length, measured: timed.length, timeouts: samples.length - timed.length,
      p50: pct(timed, 50), p95: pct(timed, 95), max: r1(timed.length > 0 ? Math.max(...timed) : null),
      eventTiming: { reported: perTap.filter((x) => x !== null).length, p50: pct(et, 50), p95: pct(et, 95), max: r1(Math.max(...et)) },
      list: samples,
    };
  }
  await browserCdp.detach().catch(() => undefined);
  await dev.close();
  return result;
}

// ---- the sync cell ----

interface Recv { t: number; msg: number; rev: number; counts: Record<string, number> }
const receivedOf = (d: Device, msg: number): Promise<Recv[]> => d.page.evaluate((m) => window.__bench!.received.filter((r) => r.msg === m), msg);

/** Taps `count` reactions at `hz` through the sender's real picker (in the page: no round trip per tap). */
async function tapBurst(sender: Device, count: number, hz: number, tag: string): Promise<{ id: string; t: number }[]> {
  return sender.page.evaluate(async ([n, rate, prefix]) => {
    const b = window.__bench!;
    const t0 = performance.now();
    const out: { id: string; t: number }[] = [];
    for (let i = 0; i < n; i++) {
      const wait = t0 + (i * 1000) / rate - performance.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const id = `${prefix}${i}`;
      out.push({ id, t: await b.trigger({ id, label: 'Like' }) });
    }
    return out;
  }, [count, hz, tag] as const);
}

/** The sender's rows on `msg` in the server log, in seq order (what the receivers must end with). */
async function senderRows(live: LiveEnv, reader: string, conv: number, msg: number, sender: string) {
  const log = await readLog(live, reader, conv);
  return log.filter((r) => r.msg === msg && r.user === sender && r.op === 'add').sort((a, b) => a.seq - b.seq);
}

/** Per receiver: when each of the sender's rows (seq) was first drawn, and lost / duplicate / out-of-order counts. */
function integrity(recv: Recv[], rows: { seq: number }[], triggers: { t: number }[], sender: string, baseCount: number) {
  const latencies: number[] = [];
  for (let k = 0; k < rows.length; k++) {
    const seen = recv.find((r) => r.rev >= rows[k]!.seq && (r.counts[sender] ?? 0) - baseCount >= k + 1);
    // The k-th row is the k-th tap (one sender, one message, a FIFO outbox): its latency is drawn-at minus tapped-at.
    if (seen && triggers[k]) latencies.push(seen.t - triggers[k]!.t);
  }
  const final = recv.length > 0 ? (recv[recv.length - 1]!.counts[sender] ?? 0) - baseCount : 0;
  let order = 0;
  for (let i = 1; i < recv.length; i++) if (recv[i]!.rev < recv[i - 1]!.rev || (recv[i]!.counts[sender] ?? 0) < (recv[i - 1]!.counts[sender] ?? 0)) order++;
  return { received: latencies.length, lost: Math.max(0, rows.length - final), dup: Math.max(0, final - rows.length), order, final, latencies };
}

async function waitConverged(devs: Device[], msg: number, sender: string, want: number, timeoutMs: number): Promise<number | null> {
  const stop = Date.now() + timeoutMs;
  while (Date.now() < stop) {
    const counts = await Promise.all(devs.map(async (d) => { const r = await receivedOf(d, msg); return r.length > 0 ? r[r.length - 1]!.counts[sender] ?? 0 : 0; }));
    if (counts.every((c) => c >= want)) return Date.now();
    await pause(50);
  }
  return null;
}

async function syncCell(live: LiveEnv, browser: Browser) {
  const run = runId();
  const [s, a, b] = [`ss-${run}`, `sa-${run}`, `sb-${run}`];
  const title = `sync-${run}`;
  addUsers(live, [s, a, b]);
  const conv = await createGroup(live, s, [a, b], title);
  const wire = await WireDevice.connect(live, a, 'seed');
  const sent = await wire.send(conv, `sync target ${run}`);
  wire.close();
  const msg = sent?.server_id;
  if (!msg) throw new Error('the target message was not sent');
  const sender = await openDevice(browser, live, s, title);
  const receivers = [await openDevice(browser, live, a, title), await openDevice(browser, live, b, title)];
  const all = [sender, ...receivers];
  const env = await envOf(sender.page, browser);
  const target = messageWith(sender.page, `sync target ${run}`);
  // Before each burst: the picker bar may have closed (a reconnect redraws the thread), and trigger() needs its buttons on screen.
  const ensureBar = async () => { await openBarFast(sender.page, target); await barStill(sender.page); };
  await ensureBar();
  const result: Record<string, unknown> = { env: { ...env, tunnel: process.env.PERF_TUNNEL === '1' } };

  // -- sync: N taps at hz, everyone online --
  if (cell.scenarios.includes('sync')) {
    const bytes0 = all.map((d) => ({ ...d.gate.bytes, http: d.pullBytes() }));
    const reactFrames0 = sender.gate.reacts().length;
    const triggers = await tapBurst(sender, cell.syncCount, cell.syncHz, 's');
    const tapWindowS = (triggers[triggers.length - 1]!.t - triggers[0]!.t) / 1000;
    const convergedAt = await waitConverged(receivers, msg, s, cell.syncCount, 60_000);
    await pause(2_000);
    const rows = await senderRows(live, a, conv, msg, s);
    const sentFrames = sender.gate.reacts().slice(reactFrames0);
    const bytes1 = all.map((d) => ({ ...d.gate.bytes, http: d.pullBytes() }));
    const per = await Promise.all(receivers.map(async (d) => ({ user: d.user, ...integrity(await receivedOf(d, msg), rows, triggers, s, 0) })));
    const lat = per.flatMap((p) => p.latencies);
    const wireBytes = bytes1.reduce((sum, x, i) => sum + (x.up - bytes0[i]!.up) + (x.down - bytes0[i]!.down), 0);
    const httpBytes = bytes1.reduce((sum, x, i) => sum + (x.http - bytes0[i]!.http), 0);
    // REACT frames the sender's device put on the wire per second of tapping (the slide's "20 taps/s -> requests/s").
    const reqPerS = tapWindowS > 0 ? sentFrames.length / Math.max(tapWindowS, 1) : null;
    result.sync = {
      sent: triggers.length, serverRows: rows.length, receivers: receivers.length, hz: cell.syncHz,
      e2e: { n: lat.length, p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99), max: r1(lat.length > 0 ? Math.max(...lat) : null) },
      lost: per.reduce((x, p) => x + p.lost, 0) + Math.max(0, triggers.length - rows.length) * receivers.length,
      dup: per.reduce((x, p) => x + p.dup, 0) + Math.max(0, rows.length - triggers.length),
      order: per.reduce((x, p) => x + p.order, 0),
      consistent: per.every((p) => p.final === rows.length),
      convergedMs: convergedAt === null ? null : convergedAt - triggers[triggers.length - 1]!.t,
      reactFrames: sentFrames.length, reactOps: sentFrames.reduce((x, f) => x + f.ops.length, 0), reqPerS: r2(reqPerS),
      bytes: { wire: wireBytes, http: httpBytes, perReaction: r1((wireBytes + httpBytes) / triggers.length), perReactionPerDevice: r1((wireBytes + httpBytes) / triggers.length / all.length) },
      perReceiver: per.map(({ latencies, ...p }) => ({ ...p, p95: pct(latencies, 95) })),
    };
  }

  // -- offline: a receiver, then the sender, off the network for offlineSec while the sender taps --
  const offline: Record<string, unknown> = {};
  for (const who of cell.scenarios.includes('offline') ? (['receiver', 'sender'] as const) : []) {
    const off = who === 'receiver' ? receivers[0]! : sender;
    const before = (await senderRows(live, a, conv, msg, s)).length;
    const recvBefore = await receivedOf(receivers[0]!, msg);
    await off.page.evaluate(() => window.__bench!.setOffline(true));
    const offAt = Date.now();
    await pause(1_000);
    await ensureBar();
    const taps = await tapBurst(sender, cell.offlineCount, cell.syncHz, who[0]!);
    const serverDuringOff = (await senderRows(live, a, conv, msg, s)).length;
    await pause(Math.max(0, cell.offlineSec * 1000 - (Date.now() - offAt)));
    // Effective: while off, the offline receiver drew nothing new, or the offline sender's taps never reached the server.
    const recvDuringOff = (await receivedOf(receivers[0]!, msg)).filter((r) => r.t >= offAt + 500).length;
    const effective = who === 'receiver' ? recvDuringOff === 0 : serverDuringOff === before;
    await off.page.evaluate(() => window.__bench!.setOffline(false));
    const onAt = Date.now();
    const want = before + taps.length;
    const doneAt = await waitConverged(receivers, msg, s, want, 60_000);
    const rowsNow = await senderRows(live, a, conv, msg, s);
    const finals = await Promise.all(receivers.map(async (d) => { const r = await receivedOf(d, msg); return r.length > 0 ? r[r.length - 1]!.counts[s] ?? 0 : 0; }));
    offline[who] = {
      offlineSec: cell.offlineSec, taps: taps.length, offlineEffective: effective, recvDuringOff, serverRowsDuringOff: serverDuringOff - before,
      recoveryMs: doneAt === null ? null : doneAt - onAt, serverRows: rowsNow.length, expected: want, finals,
      lost: finals.reduce((x, f) => x + Math.max(0, rowsNow.length - f), 0), dup: finals.reduce((x, f) => x + Math.max(0, f - rowsNow.length), 0) + Math.max(0, rowsNow.length - want),
      recvEventsBefore: recvBefore.length,
    };
    await pause(2_000);
  }
  if (cell.scenarios.includes('offline')) result.offline = offline;
  for (const d of all) await d.close();
  return result;
}

test(`perf matrix: ${cell.mode} ${cell.renderer} ${cell.profile} run ${cell.run}`, async () => {
  test.setTimeout(900_000);
  const live = liveEnv();
  test.skip(!live || !cell.mode, LIVE_SKIP);
  const startedAt = Date.now();
  const browser = await launch();
  try {
    const result = cell.mode === 'sync' ? await syncCell(live!, browser) : await pageCell(live!, browser);
    write({ status: 'ok', startedAt, durationMs: Date.now() - startedAt, ...result });
  } catch (e) {
    write({ status: 'failed', reason: String((e as Error).stack ?? e), startedAt, durationMs: Date.now() - startedAt });
    throw e;
  } finally {
    await browser.close();
  }
});
