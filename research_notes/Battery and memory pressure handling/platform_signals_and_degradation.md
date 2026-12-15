# Platform signals and degradation techniques for battery, thermal and memory pressure (Electron + browser chat, reaction animations)

Scope: reaction animations = Lottie via ThorVG WASM in Web Workers onto OffscreenCanvas, plus an ImageBitmap frame LRU. As of 13 Dec 2026. Our app runs Electron 43.8.1 (`frontend/package.json`). Desktop (macOS, Windows) first; web second.

Method note: most claims come from official docs fetched this session. Where a fact came only from my own background knowledge, or a fetch did not cover it, it is in the Gaps or Inferences subsection and not presented as cited. I went over the suggested tool-call budget (about 25 calls); the gaps list says what is still open.

---

## 1. Electron powerMonitor: which signals exist, per OS, how reliable

### Takeaway
Electron 43 gives you: battery vs AC (macOS + Windows events), a 5-level thermal state (macOS only), and a CPU "speed limit" percentage (macOS + Windows). It has **no** low-power-mode / Energy Saver / Battery Saver flag on any OS. The reliable desktop signal set is therefore `on-battery`/`on-ac`, `speed-limit-change` (< 100 means the OS is throttling) and, on macOS, `thermal-state-change`.

### Cited Findings
- `on-battery` / `on-ac` events: macOS and Windows. `powerMonitor.isOnBatteryPower()` returns a boolean; `powerMonitor.onBatteryPower` is the equivalent property. The docs say to use the two events to watch changes. The doc page does not list platform support for the method/property itself (Linux support unstated). — [Electron powerMonitor docs](https://www.electronjs.org/docs/latest/api/power-monitor)
- `thermal-state-change`: macOS only; `details.state` is `unknown | nominal | fair | serious | critical`. Doc caveat: "The same state might be received repeatedly" (so de-duplicate). `powerMonitor.getCurrentThermalState()` is macOS only and returns the same set. Docs suggest apps "may reduce expensive work or notify the user". — [Electron powerMonitor docs](https://www.electronjs.org/docs/latest/api/power-monitor)
- `speed-limit-change`: macOS and Windows; `details.limit` is the OS-advertised CPU speed limit in percent; "Values below 100 indicate that the system is impairing processing power due to thermal management." — [Electron powerMonitor docs](https://www.electronjs.org/docs/latest/api/power-monitor)
- Other events: `suspend`, `resume` (platform unstated), `lock-screen`/`unlock-screen` (macOS, Windows), `user-did-become-active`/`user-did-resign-active` (macOS), `shutdown` (Linux, macOS). Methods `getSystemIdleState(threshold)` (`active|idle|locked|unknown`) and `getSystemIdleTime()`. — [Electron powerMonitor docs](https://www.electronjs.org/docs/latest/api/power-monitor)
- The docs page does not mention low power mode or Energy Saver at all. A search of the web found no Electron feature request or API for it (I did not search the GitHub issue tracker directly). — [Electron powerMonitor docs](https://www.electronjs.org/docs/latest/api/power-monitor); search results consistent
- The thermal APIs were added by "feat: add thermal states to powerMonitor (#37935)", merged April 2023, backported via #38028. — [Electron commit ba835dd](https://ayakael.net/mirrors/electron/commit/ba835ddac111c47a49d20416f8425138cbb36dfd); [PR #38028](https://redirect.github.com/electron/electron/pull/38028)
- A W3C discussion proposes a `prefers-reduced-power` media query mapping to Windows power mode, macOS/iOS Low Power Mode and Android/ChromeOS battery saver. It is a proposal only, not shipped. — [w3 device-apis log, May 2025](https://lists.w3.org/Archives/Public/public-device-apis-log/2025May/0002.html)
- Apple's native analogue: `ProcessInfo.isLowPowerModeEnabled` plus the `NSProcessInfoPowerStateDidChange` notification, and `thermalState` with the guidance: nominal = everything on; fair = defer work the user does not need right now; serious = cut networking, location, screen updates and **animations**; critical = reduce or stop nearly all work. Community report: read the property once before registering the observer or the notification may not fire. — [Apple ProcessInfo docs](https://developer.apple.com/documentation/foundation/processinfo.md); [Apple: Responding to power notifications](https://developer.apple.com/documentation/xcode/responding-to-power-notifications.md); [Apple forums thread 660615](https://developer.apple.com/forums/thread/660615)

### Inferences
- Because Electron lacks a Low Power Mode / Battery Saver flag, on macOS the only way to see Low Power Mode from an Electron app is a native addon or polling a shell command; neither is verified here. `speed-limit-change` < 100 and `thermal-state-change` serious/critical are the closest OS-driven proxies, but they measure heat/throttling, not the user's power-saving choice.
- Treat `on-battery` as a soft "prefer cheaper" hint (cap fps or defer non-essential plays) and `speed-limit-change`/thermal as the hard "step down now" triggers. The state can arrive repeatedly, so debounce.
- Windows has no thermal-state event in Electron; `speed-limit-change` is the only thermal-ish signal there.

### Gaps
- Per-OS support for `isOnBatteryPower()` and `suspend`/`resume` is not stated on the docs page. I did not test on Linux/Windows.
- How reliable `speed-limit-change` is on Windows (how often it fires, whether it reflects the "power mode" slider) was not found in any source.
- Whether Electron 43 added any low-power-mode API after the docs I fetched: none found, not exhaustively checked in release notes.

---

## 2. Chromium itself: Energy Saver, Memory Saver, throttling, behaviour in Electron

### Takeaway
Chrome's Energy Saver lowers display refresh rate (rAF and CSS animation callbacks follow it automatically), and since Chrome 133 freezes eligible CPU-heavy background tabs. Memory Saver discards inactive background tabs. Both are Chrome-browser user settings that web pages cannot detect directly, and I found no evidence they apply inside an Electron window; the docs say nothing either way.

### Cited Findings
- Energy Saver "conserves battery power by reducing the display refresh rate", which affects scrolling, animation and video frame rate. CSS/JS animations, transitions and `requestAnimationFrame()` adjust automatically. The risk: JS animations that assume a fixed refresh rate "will run twice as slow". Recommendation: do not assume 60 Hz, drive animation by elapsed time. — [Chrome blog: Memory and Energy Saver](https://developer.chrome.com/blog/memory-and-energy-saver-mode)
- There is **no dedicated API** to detect the refresh-rate change; the blog says attempting it with current APIs is "not recommended" (you can compare rAF timestamps, but that needs constant polling). No event fires when a tab is discarded; `document.wasDiscarded` is true after a discarded tab reloads. Memory Saver exemptions are a user preference. — [Chrome blog: Memory and Energy Saver](https://developer.chrome.com/blog/memory-and-energy-saver-mode)
- Chrome 133+: with Energy Saver active, eligible background tabs are **frozen** (timers, event handlers, promises paused). Eligible = the browsing-context group hidden and silent for more than five minutes and CPU-intensive. Exempt: audio/video conferencing, Web USB/Bluetooth/HID/Serial, Web Lock or blocking IndexedDB connection. `freeze` and `resume` events are dispatched to the page. Opt-out via the BackgroundPageFreezeOptOut origin trial. — [Chrome blog: freezing on Energy Saver](https://developer.chrome.com/blog/freezing-on-energy-saver)
- Older background throttling: Chrome does not run rAF callbacks for background tabs ([2011 Chromium blog](https://blog.chromium.org/2011/03/getting-smoother-animated-web-content.html)); background timers are limited to about once per second ([2017 Chromium blog](https://blog.chromium.org/2017/03/reducing-power-consumption-for.html)).
- Battery Saver is implemented in Chrome-browser code: the Chromium tree has `chrome/browser/performance_manager/user_tuning/battery_saver_mode_manager.cc`, and the user-tuning manager enables it only when the device is on battery and below a low-battery threshold (unless the user disabled it for the session). — [Chromium source, user_tuning](https://chromium.googlesource.com/chromium/src.git/+/main/chrome/browser/performance_manager/user_tuning); [user_performance_tuning_manager.cc](https://chromium.googlesource.com/chromium/src/+/f273051fd07405cd6e3b9dbe2e9a8e7fd10592ab/chrome/browser/performance_manager/user_tuning/user_performance_tuning_manager.cc)
- A `frame_rate_throttling.cc` exists under `content/browser/performance_manager` (contents not read). The "30 fps" figure I was asked to confirm was **not** found in any Chromium source; the only "30 fps" hit was an illustrative comment in a W3C TAG review, where 15 fps was also used as an example. — [W3C TAG review #546](https://tag-github-bot.w3.org/gh/w3ctag/design-reviews/546)
- Test hooks: Energy Saver via settings, or `chrome://flags/#battery-saver-mode-available` plus the toggle at `chrome://discards`; discards via `chrome://discards` "Urgent Discard". — [Chrome blog: Memory and Energy Saver](https://developer.chrome.com/blog/memory-and-energy-saver-mode)

### Inferences
- The Battery/Energy Saver logic sits under `chrome/browser/`, which Electron does not ship (Electron is built on `content/` plus its own shell). So an Electron window most likely does **not** get Chrome's Energy Saver refresh-rate cut, Memory Saver discards or the 133+ freezing. This is an inference from where the code lives, not a documented Electron statement; verify on a real Electron build under Windows Battery Saver.
- The web build in desktop Chrome/Edge does get it, and cannot detect it. So the web build needs its own frame-time probe (our 1 Hz `perf-sampler.ts` already measures fps) rather than a platform flag. Our 60 fps loops use `raf` plus a `RAF_EARLY_MS` catch-up in `lottie-player.ts`, which are rAF-driven and so follow a lower refresh rate by playing slower, not by skipping frames (see section 7).
- In Electron, an app window that is hidden/occluded is throttled by Chromium's normal background rules (rAF off); `webContents` background throttling options exist but I did not verify their docs.

### Gaps
- Chrome's actual Energy Saver refresh-rate target (30 fps? 50%?) is not documented in what I found.
- Whether Electron windows ever receive Energy Saver/Battery Saver: no source found.
- Windows "Energy Saver" (Windows 11 name for Battery Saver) behaviour in Chromium on Windows: not covered by any fetched page.

---

## 3. Web APIs: Battery, Compute Pressure, memory, deviceMemory

### Takeaway
`navigator.getBattery()` is Chromium-only, main-thread-only and effectively non-portable. Compute Pressure is the best web-standard "am I being throttled" signal (Chrome 125+, `cpu` source only, works in workers) but is still marked experimental/limited on MDN. Memory APIs are coarse: `performance.memory` is a non-standard Chromium JS-heap number; `measureUserAgentSpecificMemory` needs cross-origin isolation and is not a pressure signal; `deviceMemory` is a rounded, capped RAM tier.

### Cited Findings
**Battery Status API**
- Status "Limited availability" (not Baseline). Secure context only. "Not available in Web Workers (not exposed via `WorkerNavigator`)". MDN page does not itself say which browsers lack it. — [MDN Battery Status API](https://developer.mozilla.org/en-US/docs/Web/API/Battery_Status_API)

**Compute Pressure API**
- Launched in Chrome 125 (origin trial from Chrome 115). Only the `"cpu"` source is supported in Chrome; "gpu", "power", "thermals" are future possibilities. Usable in Window, Dedicated Workers and Shared Workers. `observe("cpu", {sampleInterval: ms})`; the interval is a request (the UA may pick the nearest supported one) and can't change after creation. Thermal state is global and can be affected by other apps and sites. — [Chrome docs: Compute Pressure](https://developer.chrome.com/docs/web-platform/compute-pressure)
- MDN: experimental, limited availability, secure context. States: `nominal` (fine), `fair` (slightly elevated; can take more work), `serious` (consistently high; system may be throttling), `critical` (needs cooling). Not in Service Workers. Iframes need Permissions-Policy `compute-pressure` (default `self`). The spec requires substantial changes before the state changes "so states shouldn't flip-flop" (built-in hysteresis). Supported sources vary by browser/OS/hardware; check `PressureObserver.knownSources` and handle `NotSupportedError`. — [MDN Compute Pressure API](https://developer.mozilla.org/en-US/docs/Web/API/Compute_Pressure_API)
- MDN's own example: critical = disable video feeds, serious = disable filter effects, else enable all. MDN recommends `PerformanceLongTaskTiming` for after-the-fact analysis. — [MDN Compute Pressure API](https://developer.mozilla.org/en-US/docs/Web/API/Compute_Pressure_API)

**Memory APIs**
- `performance.measureUserAgentSpecificMemory()`: needs secure context **and** cross-origin isolation (`crossOriginIsolated`), else `SecurityError`. Estimates memory for the whole app "including all iframes and workers", with attribution per realm (Window, Dedicated/Shared/Service worker scope). Available in workers; experimental/limited availability. Bytes are not comparable across browsers or versions; sample at randomized intervals (MDN example averages 5 minutes). MDN's page does not say whether WebAssembly memory is included. — [MDN measureUserAgentSpecificMemory](https://developer.mozilla.org/en-US/docs/Web/API/Performance/measureUserAgentSpecificMemory)
- `navigator.deviceMemory`: approximate RAM in GB, rounded to a power of two and clamped to implementation-defined bounds (example set 2, 4, 8, 16, 32) to limit fingerprinting. Secure context only; MDN calls it **non-standard** and advises against production use (limited support, may change). Also exposed as `Sec-CH-Device-Memory`. — [MDN deviceMemory](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/deviceMemory)
- `performance.memory.usedJSHeapSize` is what our `perf-sampler.ts` reads "where Chromium exposes it" (JS heap only; I did not fetch an authoritative doc on its non-standard status, see Gaps). — repo file `frontend/src/renderer/observe/perf-sampler.ts`
- What none of them see: GPU memory (decoded ImageBitmap textures, canvas backing) and the WASM linear memory of ThorVG are not reported by `performance.memory`; `measureUserAgentSpecificMemory` may or may not include them (unstated). — gap-based, see below

### Inferences
- For a reaction system, Compute Pressure (`serious`/`critical`) is the one web-standard way to get a throttling signal on both the web build and inside Electron's renderer or its workers (Chromium 125+ is far below Electron 43's Chromium). Because it is cpu-only and global, treat it like macOS thermal: a step-down trigger.
- `deviceMemory` could set a static tier at boot but Zalo does not use it and MDN advises against production use; `hardwareConcurrency` is already used by our `maxWorkers()`.
- The web build has no battery signal on Firefox/Safari; use feature detection only, never rely on it.

### Gaps
- Per-browser support matrix for `getBattery` and `PressureObserver` (MDN's compat tables did not load in the fetch). I believe Firefox and Safari do not ship `getBattery` and Safari/Firefox have not shipped Compute Pressure, but I could not verify from fetched pages.
- Per-OS availability of Compute Pressure in Chrome (macOS, Windows, Linux) not found.
- `performance.memory` authoritative status page not fetched.
- Whether Electron needs a flag or Permissions-Policy for `PressureObserver` in a `file://`/custom-protocol renderer (secure-context question) not checked.

---

## 4. Main-process memory and Chromium memory pressure

### Takeaway
Electron exposes system/process memory numbers you must poll (`app.getAppMetrics()`, `process.getSystemMemoryInfo()`, `process.getProcessMemoryInfo()`), but no event for OS memory pressure. Chromium's internal memory-pressure listener is not exposed to apps. Handle renderer OOM after the fact through `render-process-gone`.

### Cited Findings
- `process.getSystemMemoryInfo()`: `total`, `free`; `available` (Linux only, an estimate of memory allocatable without swapping, recommended as the Linux pressure signal since `free` excludes reclaimable cache); `fileBacked`, `purgeable` (macOS; purgeable = reclaimable under pressure); `swapTotal`/`swapFree` (Windows, Linux). Units are KB. All five process methods are available in sandboxed renderers. — [Electron process docs](https://www.electronjs.org/docs/latest/api/process)
- `available` was added by PR #52299 (merged 17 Jul 2026, Linux only), backported to v42.8.0, v43.3.0 and v44 alpha. So it is in our Electron 43.8.1. — [Electron PR #52299](https://releases.electronjs.org/pr/52299)
- `process.getProcessMemoryInfo()` returns a Promise, only after app ready; on macOS `residentSet` is not provided, use `private` since macOS compresses unused pages. `process.getHeapStatistics()` = V8 heap (including `heapSizeLimit`). `process.getBlinkMemoryInfo()` = Blink allocated/total. — [Electron process docs](https://www.electronjs.org/docs/latest/api/process)
- Chromium's `base::MemoryPressureListener` is marked deprecated in Chromium; Electron PR #50763 moves off it and says the change does not affect user-facing parts. I found no Electron API that surfaces it to app code. A 2017 blink-dev "Intent to Implement: Memory Pressure API" for the web raised privacy concerns, and I found no shipped web equivalent. — [Electron PR #50763](https://releases.electronjs.org/pr/50763); [Chromium memory_pressure_listener.h](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/base/memory/memory_pressure_listener.h); [blink-dev intent](https://groups.google.com/a/chromium.org/g/blink-dev/c/kphhS7AnFig/m/uaJ3kjHfDgAJ)
- `webContents` `render-process-gone`: "Emitted when the renderer process unexpectedly disappears. This is normally because it was crashed or killed." The `details.reason` values were not on the fetched page (see Gaps). — [Electron webContents docs](https://www.electronjs.org/docs/latest/api/web-contents)
- Android: `onTrimMemory` levels. Still delivered: `TRIM_MEMORY_UI_HIDDEN` (20; release UI-only allocations such as bitmaps and **animation** resources) and `TRIM_MEMORY_BACKGROUND` (40; release rebuildable resources). `TRIM_MEMORY_RUNNING_LOW/CRITICAL` are no longer delivered since API 34; `RUNNING_MODERATE/MODERATE/COMPLETE` deprecated in API 35 and likewise not delivered. Compare with `>=` not `==`. `onLowMemory` never called since API 34. A music-player example: when backgrounded, cache fewer or smaller bitmaps. — [Android ComponentCallbacks2](https://developer.android.com/reference/android/content/ComponentCallbacks2)
- WebAssembly memory: no shrinking (listed among open design problems); freed memory stays in the heap and is not returned to the OS; growing invalidates existing ArrayBuffer views. Worker termination leaking memory is reported in Firefox and WebKit bug trackers (old/bug reports, not documented behaviour). — [WebAssembly/design #1397](https://github.com/WebAssembly/design/issues/1397); [WebKit bug 250569](https://bugs.webkit.org/show_bug.cgi?id=250569); [Mozilla bug 987799](https://bugzilla.mozilla.org/show_bug.cgi?id=987799)

### Inferences
- The OS-pressure gap means we must create our own pressure estimate: poll `getSystemMemoryInfo()` (macOS: `free + purgeable + fileBacked` is murky; Windows: `free`/swap; Linux: `available`) plus our own renderer/worker footprint from `getAppMetrics()` (already polled in the test harness). Polling cadence should be slow (every 5 to 30 s) and cheap.
- Since WASM memory cannot shrink, "terminate the worker" is the only way to give ThorVG heap back. Do it only at a quiet moment (no active plays), accept the reload cost (loading a clip costs 4 to 39 ms per `lottie-player.ts` comments), and recreate lazily. The Chromium/V8 side generally frees the memory on termination; the old Firefox/WebKit leak reports mean "verify with measurement" rather than assume.
- Android's ladder is a sound template: UI_HIDDEN (window hidden/minimized) = drop big frame caches and extra workers; BACKGROUND-equivalent (window hidden for a while or system memory low) = also drop loaded clips, terminate pool workers beyond 1, keep the min pool lazy.
- `render-process-gone reason: 'oom'` has no pre-warning, so renderer-side shrinking has to start before it (pressure estimate) and recovery has to be cheap (our reload works, section 7).

### Gaps
- Complete `reason` enum of `render-process-gone` (I recall `clean-exit`, `abnormal-exit`, `killed`, `crashed`, `oom`, `launch-failed`, `integrity-failure`, and a newer `memory-eviction`, but the fetch did not return the structure page; unverified). Check [RenderProcessGoneDetails](https://www.electronjs.org/docs/latest/api/structures/render-process-gone-details) before adding any case.
- Whether Electron exposes anything like `memory-pressure` in the main process: not found, not conclusively ruled out by an issue-tracker search.
- Windows-specific memory caveats (commit vs working set) are not on the process docs page.
- iOS `didReceiveMemoryWarning` / `os_proc_available_memory` not fetched; only Apple's power/thermal pages were.

---

## 5. Animation-specific degradation: techniques, hysteresis, remote config

### Takeaway
The published guidance converges on a small ladder: do less work per frame (cap fps), then fewer concurrent animations (drop received ones to stills), then smaller caches, then tear down workers. Platform docs give the trigger tiers; the rest is established engineering practice that needs hysteresis and a remote-tunable table. I found no source for "proven" numbers specific to Lottie/ThorVG; any thresholds below are design proposals.

### Cited Findings
- Apple thermal guidance ladder (defer, then reduce animations and screen updates, then stop nearly all work). — [Apple responding-to-power-notifications](https://developer.apple.com/documentation/xcode/responding-to-power-notifications.md)
- Chrome's own guidance: derive animation timing from elapsed time, not frame count, so a lower refresh rate does not slow the animation. — [Chrome blog](https://developer.chrome.com/blog/memory-and-energy-saver-mode)
- Compute Pressure's spec already adds hysteresis ("states shouldn't flip-flop") but a 1 to 2 s sampling window is the floor. — [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Compute_Pressure_API); [Chrome docs](https://developer.chrome.com/docs/web-platform/compute-pressure)
- Android: release UI-only resources (bitmaps, animation resources) when the UI is hidden. — [Android ComponentCallbacks2](https://developer.android.com/reference/android/content/ComponentCallbacks2)
- Zalo PC, as measured by us, has no battery/CPU/RAM-driven throttling: fixed pool sizes overridable by server remote config (per-key merge, 1 h refresh, socket push). Its only adaptive throttle is network-error based (a 20-check window, over 18 failures drops the controlled pool 6 to 3, recomputed at most every 200 ms). No use of `PressureObserver`, `getSystemMemoryInfo`, battery state or thermal (thermal appears only as a Sentry attribute name). — repo note `research_notes/2026-12-09-zalo-resource-sizing.md`; `research_notes/2026-12-09-zalo-remote-config.md`
- Existing hooks in our code that a ladder could use (all verified in source): `PlayBook.play()` returns null when reduced-motion; `SMALL_CAP = 40`; receive share `RECEIVE_PLAYS_SMALL = 32` / `BIG = 1`; adaptive worker pool (`WORKER_GROW_AT = 8`, `WORKER_IDLE_MS = 10_000`, `maxWorkers()` = at most half the cores); `MAX_LOADED = 24` clips per player with a `maxLoaded` dep; `FrameCache` smallBytes budget 16 MB plus big-group drop after 3 s. — repo files listed in section 7.

### Inferences (design proposals, not sourced)
A ladder with per-step reversible actions, driven by one `PerformanceTier` value (e.g. `full | reduced | minimal`), computed by a single module in the renderer from several inputs:

| Tier | Trigger inputs (any) | Actions |
|---|---|---|
| full | AC, thermal nominal/fair, speed-limit 100, pressure nominal/fair | today's behaviour |
| reduced | on battery AND (thermal fair+ or low battery if available), pressure `serious`, speed-limit < 100 | receive share small (32 -> ~8), big received plays off, own taps unchanged, optional 30 fps cap via the worker clock (note: file is 60 fps and the product floor is 50, so a cap is a product decision), shrink FrameCache budget, `maxWorkers` -> `workers` |
| minimal | thermal serious/critical, pressure `critical`, memory low | received animations become stills (static PNG exists: `MAX_REACT_STILL_BYTES`, `StaticRenderer`), own taps keep one small anim, terminate extra workers when idle, close all big frames, `MAX_LOADED` -> ~8 |

- **Hysteresis**: step down fast (after 1 to 2 consecutive bad samples), step up slowly (hold e.g. 30 to 60 s of good samples), one tier at a time, dwell minimum per tier, and de-duplicate repeated identical thermal events (documented to repeat). Never let the tier change mid-play; apply to new plays only.
- **Step down vs up asymmetry for memory**: shrinking caches is cheap; growing back should be lazy (load clips on demand), not eager.
- **Worker teardown** reclaims WASM heap only when an idle moment exists; schedule with the existing idle timer, recreate lazily through the existing lazy-start pool path.
- **Remote config**: expose every threshold (tier triggers, shares, budgets, dwell times, a kill-switch per signal) as `REACTION_*` keys, following the existing code-defaults + server per-key merge pattern. Since Zalo has no precedent, ship it behind a default-off flag and validate on telemetry first.
- Observability: log each tier change (with the triggering signal) using the existing observe event stream so the OKR harness can assert "no flapping".

### Gaps
- No source found for tested fps caps or cache sizes for Lottie on battery; every number in the table is a placeholder to tune.
- No Lottie/ThorVG/rlottie issue thread on battery or memory pressure was read (not searched beyond one query set).
- No evidence found on whether `OffscreenCanvas`/`ImageBitmap.close()` promptly returns GPU memory in current Chromium (commonly assumed, not verified here).

---

## 6. How to test and simulate

### Takeaway
You can fake most inputs in unit tests by injecting the signal sources; for real-OS validation, use Chrome's `chrome://discards` / Energy Saver flag for the web build, macOS `powermetrics` for energy, and DevTools CPU throttling for slow CPUs. Electron-specific simulation of thermal/battery events is not documented, so design signal providers as injectable ports.

### Cited Findings
- Chrome: enable `chrome://flags/#battery-saver-mode-available`, then toggle at `chrome://discards`; "Urgent Discard" at the same page for Memory Saver; the freezing eligibility is also inspectable at `chrome://discards`. — [Chrome blog](https://developer.chrome.com/blog/memory-and-energy-saver-mode); [Chrome blog: freezing](https://developer.chrome.com/blog/freezing-on-energy-saver)
- DevTools CPU throttling: relative to your computer (2x slowdown = about twice as slow); cannot truly simulate mobile CPUs; custom low-tier/mid-tier presets via Capture settings > CPU > Calibrate. The fetched page did not mention battery/thermal/compute-pressure emulation. — [Chrome DevTools performance reference](https://developer.chrome.com/docs/devtools/performance/reference)
- macOS `powermetrics`: Mac-only command-line tool for power measurement; Firefox docs suggest a task-level run including the `tasks` sampler (`powermetrics -h` is the better guide than the man page). Activity Monitor "Energy Impact" is a unitless relative measure; Firefox docs advise against relying on it, and Eclectic Light found it correlates with CPU-core power (mW) but not at all with GPU power, so GPU-heavy work looks cheaper than it is. — [Firefox docs: powermetrics](https://firefox-source-docs.mozilla.org/performance/powermetrics.html); [Firefox docs: Activity Monitor](https://firefox-source-docs.mozilla.org/performance/activity_monitor_and_top.html); [Eclectic Light, 29 Jun 2026](https://eclecticlight.co/2026/06/29/what-does-activity-monitor-measure/)
- Our test harness already samples `app.getAppMetrics()` (CPU/memory per process type) each second and `ioreg` GPU utilisation every 5 s on macOS, and the renderer samples fps, long tasks and heap at 1 Hz (harness-only builds). — repo files `frontend/src/main/adapters/observe/main-perf.ts`, `frontend/src/renderer/observe/perf-sampler.ts`

### Inferences
- Make the tier input an interface (`PowerSignals` with `onBattery`, `thermal`, `speedLimit`, `pressure`, `systemFreeMb`), with a fake in unit tests and a debug override (env / devtools hook) in harness builds; this also tests hysteresis deterministically.
- For fake battery in the web build: overriding `navigator.getBattery` in a Playwright init script is straightforward. For Electron main, `powerMonitor.emit('on-battery')` is a plausible test hack but I did not verify it. The macOS thermal state can be forced on a real Mac only by load, so unit-fake it.
- Real energy A/B: run the KR storm harness for fixed minutes with tier forced `full` vs `minimal` under `powermetrics --samplers cpu_power,tasks` (and GPU power) and compare mW, not Energy Impact.
- Forcing memory pressure: no cited method found; plausible options are the macOS `memory_pressure` CLI or allocating in a helper process (not verified here).

### Gaps
- No cited way to fake Electron `powerMonitor` events or the OS thermal state.
- Chrome DevTools Sensors/Compute Pressure emulation: not found in the page fetched (I recall DevTools has pressure-state emulation but could not confirm).
- Windows energy measurement tooling (e.g. Windows Performance Analyzer, `powercfg /energy`) not researched.

---

## 7. How our current code stands (read-only review, branch refactor/thread-folders)

### Takeaway
There is currently **no** battery, thermal, memory-pressure or Compute Pressure handling anywhere. Only two OS-adaptive things exist: reduced-motion (matchMedia) and `hardwareConcurrency` for the worker-pool ceiling. Our static budgets (40 small plays, 32 received, 24 loaded clips, 16 MB frame cache) are the right levers for a ladder, but they are constants, not tier-driven. The frame cache is not used by the default renderer.

### Cited Findings (from the repo)
- `frontend/src/main/compose/chat.ts:86`: `powerMonitor.on('resume', () => host.reconnectNow())` is the only `powerMonitor` use. No `on-battery`, `thermal-state-change` or `speed-limit-change` listeners; no use of `isOnBatteryPower()`.
- `frontend/src/main/adapters/windows/main-window.ts` + `recovery.ts`: `render-process-gone` logs reason/exit code and reloads the window if the reason is in `crashed, oom, abnormal-exit, launch-failed, integrity-failure`, not within 30 s of the last reload (`RELOAD_COOLDOWN_MS = 30_000`), and not `killed`/`clean-exit`. Good for `oom`; it does not shrink anything after an OOM, so a heavy renderer can OOM again 30 s later. No handling of a `memory-eviction`-style reason (unverified existence, see section 4 gaps).
- `core/play-book.ts` and `engines/thorvg-worker-renderer.ts`: `reducedMotion` reads `matchMedia('(prefers-reduced-motion: reduce)')` at each `play()` and returns null (no animation) when set. Independent of battery/thermal. `SMALL_CAP = 40` in `core/renderer.ts`.
- `core/receive-budget.ts`: received plays take a slot from a fixed share (`RECEIVE_PLAYS_SMALL = 32`, `RECEIVE_PLAYS_BIG = 1` in `shared/limits.ts`); a full share drops the play (never queued), except the pill's latest tap held in line (`REACTION_RECEIVE_LATEST`). `createReceiveBudget(limits)` takes limits as a parameter, and `load()` returns fullness 0..1; limits are fixed at creation, so tier changes would need a setter or a recreated budget.
- `core/renderer-factory.ts`: `maxWorkers()` = `max(workers, min(maxWorkers, floor(cores/2)))`; defaults `workers: 2`, `maxWorkers: 4` (`shared/reaction-config.ts`). The only hardware-adaptive sizing. Pool grows at `WORKER_GROW_AT = 8` load weight, added workers are stopped after `WORKER_IDLE_MS = 10_000` idle, the first `poolSize` workers stay.
- `workers/lottie-player.ts`: `MAX_LOADED = 24` loaded clips per player, LRU, `maxLoaded` dep overridable; `FPS = 60`, every frame drawn ("the product floor is 50 fps, so halving is not an option"); clock `raf` or timer; rAF-based plays tolerate display-rate changes only by playing slower. Loading a clip costs 4 to 39 ms vs 0.15 to 0.3 ms per frame (code comment citing 7 Dec ThorVG measurements).
- `frames/frame-cache.ts` (16 MB small LRU by bytes = w*h*4, evicted bitmaps closed; big part per playing group, dropped 3 s after it ends): constructed only in `engines/cached-blit-renderer.ts` (`SMALL_BYTES = 16 * MB`, `BIG_DROP_MS = 3000`), which is registered from `bench/bench-renderers.ts` (benchmark builds). The default renderer is `'thorvg-worker'` (`shared/reaction-config.ts`), which does not use `FrameCache`. So the 16 MB ImageBitmap cache is not in the production path today; in the default path the memory is the WASM heaps per worker and the OffscreenCanvases.
- `renderer/observe/perf-sampler.ts` reads `performance.memory.usedJSHeapSize` and fps at 1 Hz; harness-only. `main/adapters/observe/main-perf.ts` uses `app.getAppMetrics()` (and `compose/windows.ts:51` also calls it). No production code reads `process.getSystemMemoryInfo()`.
- No use of `navigator.getBattery`, `PressureObserver`, `deviceMemory` in `frontend/src`. `navigator.hardwareConcurrency` appears in `core/renderer-factory.ts` and `lib/stress.ts` only. Pool `terminate()` happens on dispose and idle-expiry only, never as a memory response.
- Consistent with Zalo PC (see Zalo note above): neither app throttles for battery or memory.

### Inferences
- Mapping the proposed tiers onto existing levers requires four small changes: (1) a tier store/port fed by main (`powerMonitor` events forwarded by IPC/preload) and renderer (`PressureObserver`, optional); (2) mutable limits on `ReceiveBudget` and `SMALL_CAP`/`maxLoaded`; (3) a `shrink()`/`trim()` on `lottie-player` (forget idle clips) and on the renderer (stop idle added workers now, not after 10 s); (4) a policy module with hysteresis and remote-config keys. The idle-timer and lazy pool path already provide the teardown/recreate mechanics.
- Before building FrameCache tiering, decide whether the cached-blit renderer is going to production; otherwise cache shrinking is moot and the memory lever is worker/clip count.
- `render-process-gone` `oom` reload could also set a "start in reduced tier" flag for the next load, closing the OOM loop.

### Gaps
- I did not measure memory per worker/ThorVG heap or the cost of clip reload on a real machine; numbers in the proposed table are not derived from measurements.
- Not checked: whether `web/` build has its own worker pool sizing path or shares `renderer-factory.ts` (assumed shared).

---

## Source reliability notes
- Primary and high-confidence: Electron docs (powerMonitor, process), Chrome developer blogs, MDN pages, Android reference, Apple docs, Chromium source listings.
- Lower confidence: WebKit/Mozilla bug reports on worker termination memory (old, not specification), blog posts from search results, "unverified recollection" items flagged in Gaps (render-process-gone enum, browser support matrix, DevTools pressure emulation).
- Conflicts: a third-party wrapper doc claimed thermal events were Windows-supported; official Electron docs say macOS only (used official). The prompt's premise that Energy Saver caps rAF to 30 fps is **not** supported by Chrome's docs (they say refresh rate is reduced, no number).
- Deprecated/experimental flags: `deviceMemory` non-standard; `measureUserAgentSpecificMemory` and Compute Pressure experimental/limited on MDN; `getBattery` limited availability; Android `TRIM_MEMORY_RUNNING_*` not delivered from API 34.
