# Benchmarking web animation performance in Chromium: methodology and harness design

Scope: automated, repeatable comparison of many animation variants (for example, React chat message enter/exit, typing indicators, scroll-to-bottom) in Chrome, Electron and Tauri. Researched November 2026. Some primary sources are Chromium source files rather than prose docs. Those are marked where it matters.

## Q1. Which metrics measure animation smoothness, and what are their limits?

### Takeaway
rAF-based FPS and LoAF see only the main thread. Smoothness of composited animations is decided in the compositor and Viz, so the reliable lab metric is per-frame presentation state (presented, partial or dropped) taken from a trace and summarized as Chrome's "percent dropped frames". Use LoAF and Event Timing/INP as secondary metrics that explain why the main thread stalled.

### Cited Findings
- **Percent Dropped Frames** is Chrome's proposed smoothness metric. It measures "the proportion of time waiting for important updates" rather than raw FPS. The proposal has three scores: the average across all non-idle frames, the worst case over 1-second sliding windows, and the 95th percentile over 1-second windows. — [web.dev: Towards an animation smoothness metric](https://web.dev/articles/smoothness)
- **Partial frames** "contain some new visual updates, without all new visual updates". The most common case is a main thread that misses its deadline while the compositor still delivers an update. Composited properties keep producing updates while the main thread is busy. — [web.dev smoothness](https://web.dev/articles/smoothness)
- **rAF-based FPS is misleading.** In web.dev's example, rAF "suggested a frame drop to 0, but *visually*, a user wouldn't be able to notice a difference!" because scrolling stayed smooth on the compositor. Polling with rAF also "doesn't actually capture all types of animation updates", sits on the critical path, and gives false positives under variable refresh rates. — [web.dev smoothness](https://web.dev/articles/smoothness)
- Chromium defines dropped frames as the number of dropped or skipped frames for an interaction, relative to the number of times the screen was expected to update (lower is better). It treats smoothness as the consistency of throughput, so jank is a change in throughput between consecutive frames. — [Chromium graphics metrics definitions (archived revision)](https://chromium.googlesource.com/chromium/src/+/a7f3967921b2960c9e901b027cbefd2536715615/docs/speed/graphics_metrics_definitions.md)
- FPS and percent dropped frames alone cannot tell steady 33 ms frames apart from rare very slow frames among fast ones, so you also need distribution and percentile views. — [web-vitals-feedback thread](https://groups.google.com/g/web-vitals-feedback/c/DYFDMOKFaCI)
- Chrome's own rendering benchmark collects the UMA histogram `Graphics.Smoothness.PercentDroppedFrames4.AllSequences`, plus `Event.ScrollJank.MissedVsyncsPercentage.PerScroll` for scrolling. — [tools/perf/benchmarks/rendering.py](https://chromium.googlesource.com/chromium/src.git/+/main/tools/perf/benchmarks/rendering.py)
- **Long Animation Frames (LoAF):**
  - A long animation frame is a rendering update delayed beyond 50 ms. Scripts that run longer than 5 ms get attributed. LoAF shipped in Chrome 123 after an origin trial in Chrome 116–122. Firefox and Safari do not support it.
  - Fields: `startTime`, `duration`, `renderStart`, `styleAndLayoutStart`, `blockingDuration` and `firstUIEventTimestamp`.
  - Each entry in `scripts[]` has `invoker`, `invokerType`, `sourceURL`, `sourceFunctionName`, `sourceCharPosition`, `forcedStyleAndLayoutDuration`, `executionStart` and `pauseDuration`.
  - Derived values: work duration = `renderStart - startTime`, and render duration = `startTime + duration - renderStart`.
  - Use `observe({type:'long-animation-frame', buffered:true})`. The `getEntriesByType` buffer holds only 200 entries.
  - Attribution covers main-thread scripts and same-origin iframes only.

  — [developer.chrome.com: Long Animation Frames API](https://developer.chrome.com/docs/web-platform/long-animation-frames)
- LoAF caveat: frames with a long `duration` but low `blockingDuration` can still hurt smoothness. Splitting tasks does not fix them, so the work itself has to shrink. The LoAF article does not cover compositor-thread frames. — [Long Animation Frames API](https://developer.chrome.com/docs/web-platform/long-animation-frames)
- The useful trace events for smoothness are `PipelineReporter` (frame timeline and stage breakdown), `TrackerValidation` (running animations) and `EventLatency` (input-driven animation latency). — [web.dev smoothness](https://web.dev/articles/smoothness)

### Inferences
- **Primary metric for each variant:** percent dropped frames (with partial frames counted separately) over the animation window, taken from a trace. Also report p50, p95 and p99 of the presented-frame interval, normalized to the vsync interval (for example, "missed vsyncs per frame").
- **Secondary metrics:** LoAF count, sum of `blockingDuration`, and `forcedStyleAndLayoutDuration` per variant. These explain main-thread cost, such as React re-renders or layout thrash during enter animations. For animations triggered by user actions (for example, sending a message), also record Event Timing / INP for that interaction.
- **Where rAF timing still helps:** as a cheap, cross-browser signal of main-thread cadence, for example for JS-driven animations like Framer Motion or react-spring that tick in rAF. Do not use it to grade CSS or WAAPI transform/opacity animations, which run on the compositor.

### Gaps
- I could not confirm a current, formal definition of how `Graphics.Smoothness.PercentDroppedFrames4` weights partial frames. The web.dev article is a proposal, and the Chromium doc is an archived revision.
- INP and Event Timing details were not re-verified in this pass. Their general definitions are well known, but no animation-specific guidance was found.

## Q2. How do the Chrome DevTools tools help with animation work?

### Takeaway
DevTools is the manual, diagnostic layer: use it to find out why a variant drops frames. It does not produce repeatable numbers. The key views are the Frames track (frame states), the Animations track (red triangle = not composited, with reasons), the Layers panel (needs advanced paint instrumentation), and the Rendering tab overlays.

### Cited Findings
- **Frames track:** each frame is idle (white), on time (green), partially presented (yellow, sparse dashes: "Chrome did its best to render at least some visual updates in time") or dropped (red, dense lines: "Chrome can't render the frame in reasonable time"). — [DevTools Performance reference](https://developer.chrome.com/docs/devtools/performance/reference)
- **Animations track:** animations are named after their CSS property or element. "Non-compositing animations are marked with red triangles". The Summary tab shows why compositing failed. — [DevTools Performance reference](https://developer.chrome.com/docs/devtools/performance/reference)
- **Layers tab and paint profiler:** both need **Capture settings > Enable advanced paint instrumentation**, which adds overhead. — [DevTools Performance reference](https://developer.chrome.com/docs/devtools/performance/reference)
- **CPU throttling** is relative to the host machine, and "DevTools can't truly simulate the CPUs of mobile devices". A **Calibrate** option creates custom presets. — [DevTools Performance reference](https://developer.chrome.com/docs/devtools/performance/reference)
- **Rendering tab:**
  - The FPS meter (Frame rendering stats) gives a real-time FPS estimate. Its reported FPS counts only fully presented frames, and it colors partial and dropped frames differently.
  - Other overlays: Paint Flashing, Layer Borders and Scrolling Performance Issues.
  - The `chrome://flags/#show-performance-metrics-hud` flag turns on a HUD with experimental smoothness scores based on Percent Dropped Frames.

  — [DevTools Performance reference](https://developer.chrome.com/docs/devtools/performance/reference); [web.dev smoothness](https://web.dev/articles/smoothness)
- **Non-composited animations insight:** the current Performance reference page does not list an insight by this name. The equivalent check is the Lighthouse audit "Avoid non-composited animations". It reads the reasons Chrome writes into the DevTools trace and lists each affected node with its failure reasons. — [Lighthouse non-composited animations](https://developer.chrome.com/docs/lighthouse/performance/non-composited-animations)

### Inferences
- **Two-tier harness:**
  1. Automated runs produce the numbers.
  2. For any variant that regresses, keep the trace (DevTools-compatible JSON or a Perfetto proto) so a developer can open it in the Performance panel and read the Frames and Animations tracks.
- **CI gate:** a cheap static check is to run a Lighthouse user flow over each variant and fail when `non-composited-animations` reports nodes.

### Gaps
- The DevTools reference page I fetched did not list the full set of current Insights (late-2026 Chrome). It is unconfirmed whether a "non-composited animations" insight exists in the panel itself.

## Q3. How do you trace frames with Perfetto and compute frame stats in SQL?

### Takeaway
Record a Chrome trace with frame-pipeline categories and load it into Perfetto trace_processor. Per-frame state comes from `PipelineReporter` / `ChromeFrameReporter` (presented, partial or dropped, plus the drop reason). Newer `Graphics.Pipeline` slices are exposed through the Perfetto stdlib module `chrome.graphics_pipeline`. Compute stats with SQL over those slices.

### Cited Findings
- **Per-frame state:**
  - Chrome emits one `PipelineReporter` event per frame, recording whether it was presented or dropped and why.
  - The `ChromeFrameReporter` proto has the states `STATE_PRESENTED_ALL`, `STATE_PRESENTED_PARTIAL` and `STATE_DROPPED`.
  - Drop reasons cover the display compositor, the main thread and the client compositor. `REASON_MAIN_THREAD` covers expensive JS and layout.
  - The legacy `ChromeFrameReporter` is deprecated in favor of `ChromeFrameReporter2` in `chrome_track_event.proto`.

  — [Chromium docs: Life of a frame](https://chromium.googlesource.com/chromium/src/+show/HEAD/docs/life_of_a_frame.md); [chrome_frame_reporter.proto mirror](https://rust-digger.code-maven.com/src/perfetto_protos-0.48.1/protos/perfetto/trace/track_event/chrome_frame_reporter.proto)
- Frames with `STATE_PRESENTED_PARTIAL` "will not show up in the dropped frame alerts", while some are still counted in `PercentDroppedFrame`, so the two numbers can disagree. — [graphics-dev: Finding the reason for dropped frames](https://groups.google.com/a/chromium.org/g/graphics-dev/c/vab1W1gP-iw)
- **Perfetto stdlib `chrome/graphics_pipeline.sql`** defines four tables, all built from `Graphics.Pipeline` slices (`WHERE name = 'Graphics.Pipeline'`):
  - `chrome_graphics_pipeline_surface_frame_steps`: steps such as `STEP_GENERATE_RENDER_PASS` and `STEP_SUBMIT_COMPOSITOR_FRAME`.
  - `chrome_graphics_pipeline_display_frame_steps`: steps such as `STEP_SURFACE_AGGREGATION` and `STEP_DRAW_AND_SWAP`.
  - `chrome_surface_frame_id_to_first_display_id`
  - `chrome_graphics_pipeline_inputs_to_surface_frames`

  — [graphics_pipeline.sql](https://chromium.googlesource.com/chromium/src.git/+/main/base/tracing/stdlib/chrome/graphics_pipeline.sql)
- For scrolling, the stdlib has `chrome_scroll_frame_info_v4` and `chrome_scroll_jank_v4_results` (scroll jank v4). Older trace_processor versions had a `chrome_dropped_frames.sql` experimental metric and a `ChromeDroppedFrames` proto. — [scroll_jank_v4.sql](https://chromium.googlesource.com/chromium/src.git/+/main/base/tracing/stdlib/chrome/scroll_jank_v4.sql); [chrome_scrolls_v4.sql](https://chromium.googlesource.com/chromium/src.git/+/main/base/tracing/stdlib/chrome/chrome_scrolls_v4.sql); [dropped_frames.proto](https://flutter.googlesource.com/third_party/perfetto/+/309a1c063d9c992700fb92f317f8bb406878e777/protos/perfetto/metrics/chrome/dropped_frames.proto)
- To record manually, use the "Web content rendering" preset in ui.perfetto.dev or `about:tracing`. — [web.dev smoothness](https://web.dev/articles/smoothness)
- Perfetto's FrameTimeline (`actual_frame_timeline_slice` / `expected_frame_timeline_slice`, with jank types) is **Android SurfaceFlinger only** (Android 12+). It does not apply to desktop Chrome traces. — [Perfetto FrameTimeline](https://perfetto.dev/docs/data-sources/frametimeline)
- Chrome's rendering benchmark uses Telemetry's low-overhead category filter plus `disabled-by-default-histogram_samples`, which captures UMA histograms such as `PercentDroppedFrames4` in the trace. — [rendering.py](https://chromium.googlesource.com/chromium/src.git/+/main/tools/perf/benchmarks/rendering.py)

### Inferences (code sketches; verify the event and arg names against your Chrome version)
- **Suggested categories** (from Chromium conventions, not one authoritative list):
  - `devtools.timeline`, `disabled-by-default-devtools.timeline` and `disabled-by-default-devtools.timeline.frame`: the Frames and Animations tracks in DevTools.
  - `cc`, `viz` and `gpu`: compositor, display and GPU work.
  - `benchmark`, plus `blink.user_timing` for `performance.mark` window markers.
  - `disabled-by-default-histogram_samples`
  - `disabled-by-default-devtools.timeline.layers` and `disabled-by-default-devtools.timeline.picture`: only for diagnosis, because they cost more.
- **Perfetto SQL sketch for per-window frame state.** It uses the `PipelineReporter` slices and their `args`. Check the exact arg keys with `SELECT DISTINCT key FROM args WHERE key GLOB '*frame_reporter*'`.

```sql
-- Window = between performance.mark('variant:start') and ('variant:end') (blink.user_timing)
INCLUDE PERFETTO MODULE slices.with_context;
WITH win AS (
  SELECT (SELECT ts FROM slice WHERE name = 'variant:start') AS t0,
         (SELECT ts FROM slice WHERE name = 'variant:end')   AS t1
), frames AS (
  SELECT s.ts, s.dur,
         EXTRACT_ARG(s.arg_set_id, 'chrome_frame_reporter.state')            AS state,
         EXTRACT_ARG(s.arg_set_id, 'chrome_frame_reporter.reason')           AS reason,
         EXTRACT_ARG(s.arg_set_id, 'chrome_frame_reporter.affects_smoothness') AS affects_smoothness
  FROM slice s, win
  WHERE s.name = 'PipelineReporter' AND s.depth = 0 AND s.ts BETWEEN win.t0 AND win.t1
)
SELECT state, reason, COUNT(*) AS n,
       ROUND(100.0 * COUNT(*) / SUM(COUNT(*)) OVER (), 2) AS pct
FROM frames GROUP BY state, reason;
```

- **Frame-interval percentiles.** Take frames that reached display (`STEP_DRAW_AND_SWAP` in `chrome_graphics_pipeline_display_frame_steps`). Compute `LEAD(ts) - ts` in SQL, then compute percentiles in Python. trace_processor's SQLite build may not provide `percentile`.

```python
from perfetto.trace_processor import TraceProcessor
tp = TraceProcessor(trace='run.pftrace')
df = tp.query("""
  INCLUDE PERFETTO MODULE chrome.graphics_pipeline;
  SELECT ts FROM chrome_graphics_pipeline_display_frame_steps
  WHERE step = 'STEP_DRAW_AND_SWAP' ORDER BY ts""").as_pandas_dataframe()
iv = df.ts.diff().dropna() / 1e6  # ms
print(iv.quantile([.5,.95,.99]), (iv > 1.5*vsync_ms).mean())
```

### Gaps
- I did not find documentation of the exact arg keys for `PipelineReporter` / `ChromeFrameReporter2` in trace_processor (for example, whether the key is `chrome_frame_reporter.state`). Verify them empirically per Chrome version.
- No current stdlib module was found that computes "percent dropped frames for non-scroll animations" directly. Scroll jank v4 covers scrolling only.

## Q4. How do you automate the measurements (Playwright, Puppeteer, Lighthouse, Telemetry, crossbench, MotionMark)?

### Takeaway
For many variants, the best fit is Playwright plus a raw CDP session:
- `Tracing.start` with frame categories, streamed to a file
- `Emulation.setCPUThrottlingRate` for throttling
- `Animation.setPlaybackRate` / `Animation.seekAnimations` to control animations
- an in-page LoAF observer

Post-process the traces with Perfetto trace_processor. crossbench and Telemetry are Chromium's own runners: crossbench is good for multi-browser and multi-flag matrices, and Telemetry for reusing Chrome's smoothness metrics. MotionMark is a reference benchmark, not a harness for your own components.

### Cited Findings
- Playwright `CDPSession` gives raw CDP access: `page.context().newCDPSession(page)`, then `send(method, params)` and `on(event)`. The docs' example drives the **Animation domain**: `Animation.enable`, the `Animation.animationCreated` event, `Animation.getPlaybackRate` and `Animation.setPlaybackRate`. — [Playwright CDPSession](https://playwright.dev/docs/api/class-cdpsession)
- **Telemetry rendering benchmark:**
  - Browser flags: `--enable-gpu-benchmarking`, `--touch-events=enabled`, `--enable-automation` and `--disable-software-compositing-fallback`. On Mac it adds `--force-color-profile=display-p3-d65`.
  - Metrics: `renderingMetric`, `umaMetric` and `tbmv3:uma_metrics`.
  - A `.notracing` variant runs without tracing overhead.

  — [rendering.py](https://chromium.googlesource.com/chromium/src.git/+/main/tools/perf/benchmarks/rendering.py)
- `--enable-gpu-benchmarking` exposes `chrome.gpuBenchmarking`, which includes `smoothScrollBy(pixels, callback, startX, startY, gestureSourceType, direction, speed)`. Telemetry uses it for synthetic scroll gestures. — [gpu_benchmarking_extension.h](https://chromium.googlesource.com/chromium/src.git/+/lkgr/content/renderer/gpu_benchmarking_extension.h); [Chromium rendering benchmarks doc (deprecated)](https://www.chromium.org/developers/design-documents/rendering-benchmarks/)
- **crossbench** (Chromium) is a cross-browser, cross-benchmark runner:
  - Browsers: Chrome, Edge, Safari and Firefox, on desktop and on Android over adb. It runs on macOS, Linux, Windows, Android and iOS.
  - Probes include `perfetto` (presets such as `perfetto:v8`), `profiling`, `v8.log` and `trace_processor`. `--browser-config` runs a matrix of flag sets.
  - Results go to `cb.results.json` (min/max/average) with per-run raw traces.
  - Example commands: `./cb.py loading --url=cnn.com,5s` and `./cb.py speedometer --repeat=3`.

  — [crossbench README](https://chromium.googlesource.com/crossbench/+/HEAD/README.md)
- **MotionMark 1.3:**
  - It detects the rAF frequency and sets its target frame rate from it. Before 1.3 it assumed 60 fps.
  - Running at 120 Hz scores lower, so WebKit recommends a 60 Hz display for cross-browser comparisons.
  - Only animation frames count toward the score; mutation frames are excluded. The default profile is now "slope", and the final score is the geometric mean of the subtests.
  - 1.3.1 is the current point release.

  — [WebKit: Announcing MotionMark 1.3](https://webkit.org/blog/14908/motionmark-1-3/); [MotionMark 1.3.1](https://www.browserbench.org/MotionMark1.3.1/)

### Inferences: harness sketch (Playwright + CDP, Node)

```ts
// bench.ts — one run of one variant
import { chromium } from 'playwright';
import fs from 'node:fs';

const CATS = ['devtools.timeline','disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame','cc','viz','gpu','benchmark',
  'blink.user_timing','disabled-by-default-histogram_samples'];

export async function runVariant(url: string, variant: string, run: number, cpu = 1) {
  const browser = await chromium.launch({ headless: false, args: [
    '--enable-gpu-benchmarking', '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
    '--disable-software-compositing-fallback', '--force-device-scale-factor=1' ]});
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const cdp = await page.context().newCDPSession(page);
  await page.addInitScript(() => {               // in-page LoAF collector
    (window as any).__loaf = [];
    new PerformanceObserver(l => (window as any).__loaf.push(...l.getEntries().map(e => e.toJSON())))
      .observe({ type: 'long-animation-frame', buffered: true });
  });
  await page.goto(`${url}?variant=${variant}`);
  await page.waitForLoadState('networkidle');
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });
  await page.evaluate(() => window.__warmup?.());          // warmup: run the animation N times, unrecorded
  await cdp.send('Tracing.start', { transferMode: 'ReturnAsStream', streamFormat: 'proto',
    traceConfig: { recordMode: 'recordContinuously', includedCategories: CATS } });
  await page.evaluate(async () => { performance.mark('variant:start');
    await window.__runScenario();  // e.g. append 50 chat messages with enter animation
    performance.mark('variant:end'); });
  const done = new Promise<any>(r => cdp.once('Tracing.tracingComplete', r));
  await cdp.send('Tracing.end');
  const { stream } = await done;
  const out = fs.createWriteStream(`traces/${variant}-${run}.pftrace`);
  for (;;) { const c = await cdp.send('IO.read', { handle: stream });
    out.write(Buffer.from(c.data, c.base64Encoded ? 'base64' : 'utf8')); if (c.eof) break; }
  out.end(); await cdp.send('IO.close', { handle: stream });
  const loaf = await page.evaluate(() => (window as any).__loaf);
  await browser.close();
  return { loaf };
}
```

- **Run order:** use a fresh browser per run, randomize the order of variants within each round to cancel thermal and background drift, and keep traces for the regressing variants.
- **Puppeteer:** works the same way (`page.createCDPSession()` / `page.tracing.start({categories})`). The CDP calls are identical.
- **Lighthouse user flows:** suit timespan audits of a single interaction, such as INP-like metrics and the non-composited-animations audit. They are a poor fit for frame statistics over many runs.
- **Animation domain uses:** `Animation.setPlaybackRate`, for example 0.1 to slow an animation down for visual review in debugging. For deterministic screenshots, use `Animation.seekAnimations` / `Animation.setPaused`. Do not use them during timed runs, because they change the workload.
- **`Performance.getMetrics`:** useful for main-thread totals (`LayoutCount`, `RecalcStyleCount`, `LayoutDuration`, `ScriptDuration`, `TaskDuration`) taken as a delta around the scenario. Its `Frames` metric counts document frames (iframes), not rendered frames. This comes from my knowledge of the CDP spec and was not re-fetched here.

### Gaps
- Not re-verified in this pass: the CDP `Tracing.start` parameter names (`traceConfig`, `streamFormat: 'proto'`, `transferMode`) and the Lighthouse user-flow API. They follow the CDP spec as I know it. Check them against chromedevtools.github.io/devtools-protocol.
- crossbench's README does not mention MotionMark or a dedicated smoothness probe. It is unconfirmed whether crossbench ships animation-smoothness metrics.
- No current (2026) documentation was found for Telemetry's `renderingMetric` fields. The rendering.py snapshot names the metric but not its outputs.

## Q5. How do you benchmark animations in Electron and Tauri?

### Takeaway
Electron is Chromium, so the same harness applies:
- Playwright `_electron` gives page-level CDP.
- `contentTracing` gives in-app Perfetto traces.
- `--enable-gpu-benchmarking` can be added as a Chromium switch.

Tauri is Chromium only on Windows (WebView2). There you set `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=N` and attach with `connectOverCDP`. On macOS and Linux, Tauri uses WebKit, so none of the Chromium frame metrics apply.

### Cited Findings
- **Electron `contentTracing`:**
  - It runs in the main process and can only be called after `app` is ready. Traces are written in Perfetto protobuf format; legacy JSON is no longer supported.
  - API: `startRecording(TraceConfig | TraceCategoriesAndOptions)`, `stopRecording([path])` (resolves to the file path), `getCategories()` and `getTraceBufferUsage()`. There is an extra `electron` category.

  — [Electron contentTracing](https://www.electronjs.org/docs/latest/api/content-tracing)
- **Playwright `_electron`:**
  - Support is experimental (Electron v21+). The entry point is `_electron.launch({ args:['main.js'], executablePath, env })` followed by `electronApp.firstWindow()`.
  - Launch times out if the `EnableNodeCliInspectArguments` fuse is disabled.

  — [Playwright Electron](https://playwright.dev/docs/api/class-electron)
- **Playwright and WebView2:** Playwright attaches to WebView2 with `connectOverCDP` once the process gets `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=<port>"`. The first WebView2 app to start takes the port, so use a unique port per instance. — [Playwright WebView2](https://playwright.dev/docs/webview2)
- **Alternative to the environment variable:** the same argument can be set through a registry policy value. — [Microsoft: Debug WebView2 in VS Code](https://learn.microsoft.com/microsoft-edge/webview2/how-to/debug-visual-studio-code)
- **Tauri `additionalBrowserArgs`:** a third-party guide sets it in `tauri.conf.json`, but this was not confirmed in Tauri's official docs. Playwright reaches only the web content, not Tauri's native IPC, menus or dialogs. — [takazudo Tauri notes](https://takazudo-zudo-tauri.pages.dev/pj/zudo-tauri/docs/frontend/playwright-engine-pitfall)

### Inferences
- **Electron options:**
  - Call `app.commandLine.appendSwitch('enable-gpu-benchmarking')` before ready, so the same synthetic gestures as Chrome work.
  - Either use Playwright `_electron` plus `context.newCDPSession(page)` to run the same `runVariant` logic, or trigger `contentTracing.startRecording({ included_categories: CATS })` over IPC around the scenario.
  - Both produce Perfetto traces that the same SQL pipeline can analyze.
- **Tauri on Windows:** WebView2's Chromium version follows the installed Edge runtime. Record `navigator.userAgent` / the runtime version with each result.
- **Tauri on macOS (WKWebView):** measurement falls back to Safari Web Inspector timelines (manual) and in-page rAF/`performance.now()` sampling. There is no LoAF, no Chromium tracing, and no CDP. Treat these as main-thread-only numbers that cannot be compared with Chromium compositor metrics.

### Gaps
- No official Tauri documentation was found for enabling the WebView2 debug port or for Safari Web Inspector usage. These were not researched in depth here.
- Not verified: whether Electron's `contentTracing` captures `PipelineReporter` with the same categories as Chrome. It probably does, since it is the same Chromium build, but this is unconfirmed.

## Q6. Methodology: warmup, runs, CPU throttling, refresh rate, headless vs headed, GPU flags, statistics

### Takeaway
Run headed, on real GPU hardware, at a fixed and recorded display refresh rate (60 Hz for comparability). Use a fresh browser per run with warmup iterations, interleave the variants, collect at least 10–30 runs per variant, and compare the distributions with non-parametric tests. Headless Chrome uses software rendering by default and is built for deterministic, not vsync-accurate, output, so its frame numbers should not be trusted for smoothness.

### Cited Findings
- **Headless rendering:** headless Chrome forces software rendering by default. `--enable-gpu` lifts that; on Linux, GPU autodetection needs an X display, and `--use-angle=vulkan` has worked without X on some setups. — [Using GPU hardware in headless Chrome](https://chromium.googlesource.com/chromium/src.git/+/main/docs/gpu/using-gpu-hardware-in-headless-chrome.md)
- **Headless vsync:** a Chromium headless design doc says headless cares about "deterministic and complete rendering" and not about missing vsync deadlines. It proposes BeginFrame control in place of the real vsync source. New Headless (Chrome 112+) creates platform windows but does not display them. — [Chromium headless BeginFrame design doc](https://docs.google.com/document/d/1LVMYDkfjrrX9PNkrD8pJH5-Np_XUTQHIuJ8IEOirQH4/export?format=pdf); [developer.chrome.com new headless](https://developer.chrome.com/articles/new-headless)
- **Refresh rate:** it changes scores. MotionMark scores lower at 120 Hz and recommends 60 Hz for comparisons. — [WebKit MotionMark 1.3](https://webkit.org/blog/14908/motionmark-1-3/)
- **CPU throttling** is a multiplier relative to the host, not a model of a real device. Calibrate it per machine. — [DevTools Performance reference](https://developer.chrome.com/docs/devtools/performance/reference)
- **Chrome's own smoothness runs:** they force a GPU path with `--disable-software-compositing-fallback`, pin the color profile on Mac, and keep a no-tracing variant to measure tracing overhead. — [rendering.py](https://chromium.googlesource.com/chromium/src.git/+/main/tools/perf/benchmarks/rendering.py)
- **Aggregation:** averages hide rare long frames, so report the distribution or tail (p95 / worst window). — [web-vitals-feedback thread](https://groups.google.com/g/web-vitals-feedback/c/DYFDMOKFaCI); [web.dev smoothness](https://web.dev/articles/smoothness)
- **Headless reports are anecdotal:** one write-up reports 60 FPS WebGL in headless Chrome with the GPU enabled, and a forum post reports audio/animation sync drifting in headless but not headed mode. — [createit WebGL headless](https://www.createit.com/?p=3319); [three.js forum](https://discourse.threejs.org/t/three-js-with-webgpu-on-headless-chrome/53701)

### Inferences (recommended protocol)
1. **Environment:**
   - Use a dedicated machine on AC power with the display awake and lid open.
   - Fix the refresh rate (60 Hz; also 120 Hz if the target is ProMotion) and record it.
   - Disable other apps and notifications, and pin the Chrome version: Chrome for Testing, or crossbench's auto-downloaded versions.
2. **Flags:**
   - Run headed with `--disable-renderer-backgrounding`, `--disable-background-timer-throttling`, `--disable-backgrounding-occluded-windows` and `--disable-software-compositing-fallback`.
   - Fix the window size and DPR.
   - Avoid `--disable-gpu-vsync` / `--disable-frame-rate-limit` for smoothness runs, because they remove the vsync deadline that defines a drop.
   - Check `chrome://gpu` once per machine.
3. **Warmup:** discard 1–3 iterations of the scenario per run. They absorb JIT, font, image decode and layer creation costs. Then measure a fixed workload, such as N messages or a fixed duration of at least 5 s.
4. **Runs:** at least 10 runs per variant per throttle level (1x and 4x), with each round's variant order randomized and a fresh browser profile per run.
   - Do a separate no-tracing pass (LoAF and rAF only) to check that tracing overhead does not change the ranking.
5. **Metrics per run:**
   - percent of frames dropped and percent partial (from the trace)
   - p50 / p95 / p99 frame interval in vsync units
   - worst 1 s window
   - LoAF count and sum of `blockingDuration`
   - Layout and RecalcStyle deltas
6. **Statistics:**
   - Compare variants by median with bootstrap 95% CIs, using a Mann-Whitney U test (or a permutation test).
   - Apply a Holm or Benjamini-Hochberg correction when comparing many variants.
   - Report effect size, for example the difference in medians in percentage points of dropped frames.
   - Flag any variant whose CI overlaps the baseline as "no difference".
7. **Headless:** use it only for functional checks and for counts that do not depend on the GPU (LoAF, layout counts, the non-composited audit). Do not use it for dropped-frame comparisons.

### Gaps
- I found no authoritative, quantitative comparison of compositor frame timing between headless and headed Chrome. The recommendation to avoid headless rests on the software-rendering default and the BeginFrame design intent, not on measured data.
- No Chromium-published guidance on the minimum number of runs for smoothness metrics was found. The 10–30 range is a general benchmarking convention, not a sourced figure.
