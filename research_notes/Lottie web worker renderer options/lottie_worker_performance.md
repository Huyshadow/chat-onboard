# Lottie rendering in Web Workers vs main-thread rAF, for many small looping reactions

Researched 1 Dec 2026. Local baseline: `research_notes/2026-11-23-lottie-renderer-benchmark.md` (our lottie-lab run, Chrome 157: ThorVG-in-workers was the only renderer at 60 fps with 12 and 40 copies at 64 px; lottie-web SVG ~5 fps and lottie-web Canvas2D ~12 fps at 40 copies).

Short version: I found no independent, published head-to-head benchmark of lottie-web (SVG/canvas, main thread or worker) against WASM renderers in workers. The strongest external evidence is production code. Telegram Web K (tweb) keeps all sticker rendering in a pool of at most 4 workers running a WASM rasterizer. In July 2026 it switched that rasterizer from rlottie to **tlottie**, a new Rust/WASM engine. LottieFiles (dotlottie-web/ThorVG) documents a worker mode but publishes no numbers. tlottie's own benchmarks put it 12–36% faster per frame than ThorVG at 64 px on the packs we sampled. That agrees with our result: draw off the main thread, use a WASM software rasterizer, and use a small worker pool.

## 1. Published benchmarks and engineering write-ups

### Takeaway
No neutral lottie-web vs ThorVG/Skottie/rlottie web benchmark turned up. What exists is vendor material from LottieFiles and ThorVG, an engine author's native benchmarks (tlottie vs rlottie/ThorVG), and production code (Telegram Web K), all pointing to "WASM raster in workers". Discord, Slack and Meta have published nothing on how they render Lottie stickers or reactions on the web.

### Cited Findings
- **Telegram Web K renders stickers in WASM inside workers and replaced rlottie with tlottie.** Commit "Replace rlottie with tlottie" is dated 2026-07-21. The previous commit (2026-07-15) is "Fix blank stickers in Safari by not SharedWorker-pooling rlottie decode". The worker is `src/lib/lottie/tlottie.worker.ts`, and it vendors `tlottie.wasm` plus `tlottie.nosimd.wasm` for browsers without WASM SIMD — [tweb repo](https://github.com/morethanwords/tweb) (`src/lib/lottie/`, `scripts/vendor-tlottie.mjs`, commit history read via GitHub API)
- tlottie is a "Rust library for drawing Lottie animations". The repo was created 2026-07-14 and is "benchmarked across 17k+ animations from Telegram, against rlottie and thorvg", with SIMD on NEON/SSE2/AVX2/AVX512 and WASM — [dkaraush/tlottie README](https://github.com/dkaraush/tlottie)
- tlottie frame time vs Telegram's rlottie (2019 fork), native builds: macOS arm −61.5% at 64 px, −47.6% at 320 px; linux x86 −70.0% at 64 px; Android Fold7 −64.7% at 64 px — [tlottie README Benchmarks](https://github.com/dkaraush/tlottie)
- Per-pack 64 px frame times on an Apple M4 Pro (native), tlottie vs ThorVG: ABCEmoji 0.036 vs 0.041 ms (≈−12%), AlienEmoji 0.075 vs 0.087 ms (≈−14%), AmanitaPhalloides 0.164 vs 0.253 ms (≈−35%), AngryCrow 0.218 vs 0.339 ms (≈−36%). There is no aggregate vs ThorVG, and no engine versions are given. Some packs are slower than rlottie_2019 (GlowingFont +60.8%) — [tlottie macOS benchmark page](https://dkaraush.github.io/tlottie/benchmarks/macos.html)
- The npm wrapper `tlottie` claims "23–73% faster frame times than rlottie/ThorVG". Its WASM is ~418 KB raw, 163 KB gzip, 131 KB brotli, and an `opt-level="z"` build would be smaller but "about 50% slower" — [tlottie npm README 0.1.24](https://cdn.jsdelivr.net/npm/tlottie@0.1.24/README.md)
- LottieFiles' May 2026 post on dotlottie-web WebGL/WebGPU cites a "150%+ GPU rendering performance gain" (workload not stated). It also says a single matte with a couple of effects "can push one core to 100%" on the software renderer. It gives no fps, CPU or memory numbers and makes no comparison to lottie-web — [LottieFiles blog, 8 May 2026](https://lottiefiles.com/blog/working-with-lottie-animations/hardware-accelerated-lottie-on-the-web-dotlottie-web-now-ships-webgl-webgpu)
- LottieFiles claims its runtimes "outperform the current web player by a significant margin" per a "performance index". I did not find that index — [LottieFiles runtimes](https://lottiefiles.com/runtimes)
- Canva's iOS case study (ThorVG vs rLottie, native iOS, not web) reports ThorVG "80% faster and 70% more efficient". This is vendor-published — [LottieFiles blog](https://lottiefiles.com/blog/working-with-lottie-animations/canva-enhances-ios-rendering-faster-and-efficient-with-thorvg)
- web.dev's OffscreenCanvas demo shows a main-thread canvas animation stalling when the main thread is busy, while the worker version keeps playing. It is a qualitative demo with no Lottie numbers — [web.dev OffscreenCanvas](https://web.dev/articles/offscreen-canvas)
- Chromium itself ships a lottie-web worker variant (`third_party/lottie`) that renders through a worker thread and an OffscreenCanvas — [Chromium third_party/lottie](https://chromium.googlesource.com/chromium/src/third_party/+/master/lottie/)
- Discord: its engineering blog covers animated WebP/AVIF for emoji, not Lottie rendering. Stickers may be APNG or Lottie, and Lottie files with raster images are blocked — [Discord blog](https://discord.com/blog/modern-image-formats-at-discord-supporting-webp-and-avif); [Discord support community](https://support.discord.com/hc/it/community/posts/4403611337367-Allow-Lottie-Stickers-to-use-raster-images)
- Firefox has an open bug on heavy path-rendering load from several Lottie animations at once — [Mozilla bug 1698365](https://bugzilla.mozilla.org/show_bug.cgi?id=1698365)
- Third-party guide (unmeasured, low confidence): the canvas renderer is "significantly faster" than SVG with many simultaneous animations, and pausing off-screen animations saves "60–80% CPU" on an 8-animation page — [dev.to guide 2025](https://dev.to/fazalshah/lottie-animation-performance-the-complete-optimization-guide-2025-3e6h)

### Inferences
- The production chat client most similar to ours (Telegram Web K) moved from one WASM-in-worker engine to a faster WASM-in-worker engine. It did not move to lottie-web or to a GPU path. That backs our finding that ThorVG workers win, and suggests the rasterizer inside the worker matters as much as being in a worker at all.
- tlottie vs ThorVG gains are largest on complex packs (≈35%) and small on simple emoji (≈12%). Reactions are mostly simple, so expect a modest gap there.
- Our lottie-lab ordering (SVG < HTML < lottie-web canvas < ThorVG→Canvas2D on the main thread, all collapsing by 40 copies) matches the qualitative external claims (canvas beats SVG at many instances; main-thread work stalls). Nothing external contradicts it.

### Gaps
- No public Skottie/CanvasKit-on-the-web vs lottie-web numbers turned up in this pass.
- No Slack or Meta (Messenger/WhatsApp web) posts on Lottie reactions turned up.
- tlottie benchmarks are native and author-published; I found no WASM-in-browser comparison vs ThorVG/dotlottie-web.
- The LottieFiles "performance index" was not found.

## 2. Many concurrent instances: worker per animation vs pool, canvas per instance vs shared, transfer cost

### Takeaway
Every production or vendor design found uses a small shared pool, not a worker per animation: tweb uses min(4, cores), dotlottie-web shares one worker by default, and tlottie defaults to one worker. Each canvas is transferred once with `transferControlToOffscreen`, or the worker sends `ImageBitmap`s to a per-tab compositor. Frames of identical stickers are cached and shared by name.

### Cited Findings
- tweb lottie worker count: `const threads = Math.min(4, navigator.hardwareConcurrency ?? 4); lottieWorkers: threads` — [tweb src/config/app.ts](https://github.com/morethanwords/tweb)
- tweb sends each sticker to a worker by hashing its cache name (`getWorkerIndexForName`, hash % workers): "cache-affine routing, cross-tab sharing for free". The same sticker always lands on the same worker, so decoded frames are reused — [tweb lottiePlayer.ts / lottieMessagePort.ts](https://github.com/morethanwords/tweb)
- tweb runs lottie in a SharedWorker where it can (shared across tabs). Because a SharedWorker cannot hold an OffscreenCanvas, it decodes in the shared worker and ships ImageBitmaps to a per-tab "compositor" worker that owns the canvases. Safari gets per-tab dedicated workers instead because a module SharedWorker "silently wedges" there (blank stickers) — [tweb lottiePlayer.ts, apiManagerProxy.ts](https://github.com/morethanwords/tweb)
- The tweb worker keeps a per-sticker frames cache (`framesCacheByName: Map<string, {frames: Map<number, ImageBitmap>, refs}>`) with a `cachingDelta` rule. Frames are produced from the WASM heap with `createImageBitmap(imageData)` and exported with `transferToImageBitmap()` — [tweb tlottie.worker.ts](https://github.com/morethanwords/tweb)
- In tweb, one shared caller canvas (LottieIcon) is not eligible for offscreen mode: `!options.canvas // LottieIcon shares ONE caller canvas across players` — [tweb lottiePlayer.ts](https://github.com/morethanwords/tweb)
- dotlottie-web: "By default, all `DotLottieWorker` instances share the same worker". `workerId` groups animations into named workers, and the docs say to consider device capabilities when picking the count — [LottieFiles web-worker docs](https://docs.lottiefiles.com/en/runtimes/distributions/js/v0.x/advanced/web-worker.md)
- dotlottie-web worker mode "always uses the CPU renderer". The GPU backends have no worker equivalent, per the docs, because they need a live GPU context on the main thread — [LottieFiles core concepts](https://docs.lottiefiles.com/en/runtimes/distributions/js/v0.x/core-concepts.md)
- tlottie wrapper: pool of workers, each with its own WASM instance, default pool size 1 (`configureTLottie({workerCount})`). Per-frame progress events are off by default "because each one costs a postMessage" — [tlottie npm README](https://cdn.jsdelivr.net/npm/tlottie@0.1.24/README.md)
- dotlottie-web WebGL/WebGPU: renderers are created per canvas. For many small animations the post says to share one `GPUDevice` across renderers — [LottieFiles blog](https://lottiefiles.com/blog/working-with-lottie-animations/hardware-accelerated-lottie-on-the-web-dotlottie-web-now-ships-webgl-webgpu)

### Inferences
- A pool of about min(4, cores) workers, with sticker-affine routing so frame caches are shared, is the proven shape for chat reactions. One worker per reaction would multiply WASM instances and engine memory (tweb notes the engine is "half a megabyte a worker"), and nothing external supports it.
- Our lab's WebGL result (one context per copy, capped at 14) agrees with the vendor advice to share one GPU device or context. The GPU path also cannot live in a dotlottie worker.
- postMessage cost is avoided by drawing straight into a transferred OffscreenCanvas. The ImageBitmap path is a fallback (SharedWorker) or used for caching. Neither tweb nor tlottie sends per-frame messages to the main thread by default.

### Gaps
- No measured numbers on postMessage or ImageBitmap transfer cost per frame for 64 px reactions.
- No data on a shared atlas canvas (many reactions in one canvas) vs one OffscreenCanvas per reaction. tweb uses one canvas per player.

## 3. Frame pacing in workers

### Takeaway
`requestAnimationFrame` in dedicated workers is Baseline (since March 2023) and pauses in background tabs. tweb does not use worker rAF for sticker playback: it runs a deadline-corrected `setTimeout` clock in the worker and explicitly suspends it on `visibilitychange`, because SharedWorker timers are not throttled. In Electron, `backgroundThrottling` controls this per BrowserWindow.

### Cited Findings
- `DedicatedWorkerGlobalScope.requestAnimationFrame` is "Baseline: Widely available since March 2023". It needs an owner window (else `NotSupportedError`), runs at display refresh rate, and "calls are paused in most browsers when running in background tabs or hidden iframes" — [MDN](https://developer.mozilla.org/en-US/docs/Web/API/DedicatedWorkerGlobalScope/requestAnimationFrame)
- Chrome shipped OffscreenCanvas together with DedicatedWorker rAF — [Blink Intent to Ship](https://groups.google.com/a/chromium.org/g/blink-dev/c/hRZ_P2o-aEk/m/oPEmHWFLAwAJ?e=48417069). Firefox's tracking bug notes that worker rAF must be modulated by the owning window's visibility and does not depend on the main thread — [Mozilla bug 1203382](https://bugzilla.mozilla.org/show_bug.cgi?id=1203382)
- tweb worker clock: `freeRun.frThen = Math.max(now, freeRun.frThen + freeRun.frInterval); // deadline-corrected cadence; setTimeout(this.freeRunTick, ...)` — [tweb tlottie.worker.ts](https://github.com/morethanwords/tweb)
- tweb hidden-tab handling: "SharedWorker timers are NOT tab-throttled - fully pause free-run clocks while hidden", wired via `visibilitychange` → `suspendAllTabPlayers` — [tweb lottieLoader.ts](https://github.com/morethanwords/tweb)
- tweb halves frame rate (skipRatio 0.5, i.e. 30 fps) for stickers under 100×100 px on Android, iOS and non-Apple-silicon Macs — [tweb lottiePlayer.ts](https://github.com/morethanwords/tweb)
- dotlottie-web `useFrameInterpolation` is on by default and draws at display refresh (60 or 120 Hz). Turning it off draws only on whole frame changes, so a 30 fps animation draws 30×/s, "roughly halving rendering cost" — [LottieFiles performance docs](https://docs.lottiefiles.com/en/runtimes/distributions/js/v0.x/advanced/performance.md)
- tlottie requires worker rAF and pauses off-screen players via IntersectionObserver — [tlottie npm README](https://cdn.jsdelivr.net/npm/tlottie@0.1.24/README.md)
- Electron `webPreferences.backgroundThrottling` (default true) throttles animations and timers in the background and affects the Page Visibility API. When false, visibility stays "visible" even when the window is minimized or occluded, and it applies to every WebContents in the BrowserWindow. A 2026 fix covers a blank WebContentsView after `setBackgroundThrottling(false)` while hidden — [Electron mirror commit](https://ayakael.net/mirrors/electron/commit/2190793fe6351e50940dec077907eaac1f16471c); [Electron PR 52844](https://releases.electronjs.org/pr/52844)
- Chrome does not call rAF in background pages, and has not since 2011 — [Chrome blog: background tabs](https://developer.chrome.com/blog/background_tabs.md.txt)

### Inferences
- For Electron, keep `backgroundThrottling: true` (the default) so reactions stop when the window is hidden. If a timer-driven worker clock like tweb's is used, add an explicit `visibilitychange` suspend, because worker timers are not guaranteed to be throttled the way rAF is.
- Our lab's worker result counted player frame events, not presented frames. Neither worker rAF nor a setTimeout clock guarantees compositor presentation. A Performance trace is still needed, as our notes already say.
- Reactions are usually 60 fps source at 64 px. Dropping to 30 fps on weak hardware, as tweb does, is an accepted production trade-off.

### Gaps
- No published measurements of vsync alignment or jitter for worker rAF vs a setTimeout clock.
- No current confirmation of whether Electron's `backgroundThrottling: false` keeps worker rAF running in an occluded window.

## 4. Memory, startup/parse time and bundle size

### Takeaway
Download sizes, measured from npm on 1 Dec 2026 (uncompressed):
- **lottie-web:** light build 168 KB, worker build 316 KB, full 306 KB.
- **dotlottie-web:** 1.23 MB WASM, about 500 KB compressed.
- **tlottie:** 418 KB WASM, 163 KB gzip.
- **CanvasKit:** 7.3 MB WASM.

No source gives per-instance memory figures for lottie-web's JS object graph vs a WASM heap.

### Cited Findings
- npm package files (measured with `npm pack --dry-run`, 1 Dec 2026):
  - **lottie-web 5.13.0** (last modified 2025-05-21), `build/player` minified UMD: `lottie_light.min.js` 168 KB, `lottie_light_canvas.min.js` 203 KB, `lottie_svg.min.js` 243 KB, `lottie_canvas.min.js` 266 KB, `lottie.min.js` 306 KB, `lottie_worker.min.js` / `lottie_canvas_worker.min.js` 316 KB.
  - **@lottiefiles/dotlottie-web 0.83.2:** `dotlottie-player.wasm` 1.23 MB (webgl 1.36 MB, webgpu 1.41 MB), `index.js` 161 KB.
  - **canvaskit-wasm 0.42.0:** `canvaskit.wasm` 7.3 MB (full 8.2 MB).
  - **@thorvg/lottie-player 1.1.4** (unpacked 10 MB).
  
  — [npm registry](https://www.npmjs.com/package/lottie-web), [dotlottie-web](https://www.npmjs.com/package/@lottiefiles/dotlottie-web), [canvaskit-wasm](https://www.npmjs.com/package/canvaskit-wasm)
- The dotlottie-web WASM engine is "about 500 KB compressed" and is fetched from a CDN on first construction. `DotLottie.preload()` or `<link rel=preload as=fetch crossorigin>` is advised. WebGL and WebGPU ship separate WASM blobs — [LottieFiles performance docs](https://docs.lottiefiles.com/en/runtimes/distributions/js/v0.x/advanced/performance.md)
- tweb preloads the engine into every worker ahead of the first sticker ("half a megabyte a worker fetches and compiles for its first animation otherwise"), via `loadLottieEngine` → `invokeLottieEverywhere('loadWasm')` — [tweb lottieLoader.ts](https://github.com/morethanwords/tweb)
- tweb October 2026 commits: "Lottie: animations off screen stop holding memory, and the workers give it back after a burst" (2026-10-19), plus a long-session memory test across workers — [tweb commit history](https://github.com/morethanwords/tweb)
- In our lab, init for 40 copies was 472 ms for ThorVG workers vs 1.8 s for lottie-web canvas and 4.4 s for ThorVG→Canvas2D on the main thread — `research_notes/2026-11-23-lottie-renderer-benchmark.md`

### Inferences
- A per-worker WASM engine costs about one download (cached) plus one compile and instantiate per worker. With 4 workers that is paid 4×, so preload it at app start, as tweb does.
- CanvasKit's 7 MB WASM is hard to justify for 64 px reactions in an Electron app, and even more so on web.
- Off-screen release and post-burst shrinking of WASM memory are real issues that tweb fixed in October 2026. WASM linear memory does not shrink by itself, so plan for explicit destroy and cleanup.

### Gaps
- No per-instance memory numbers (MB per animation) found for lottie-web, dotlottie-web, tlottie or Skottie.
- No published parse-time numbers per engine; tlottie pages show an undefined "MiB" column only.

## 5. Known pitfalls

### Takeaway
The main documented pitfalls are:
- Safari SharedWorker and OffscreenCanvas quirks (tweb keeps Safari on main-thread paint by default).
- dotlottie worker mode is CPU-only.
- One WebGL context per animation does not scale.
- WASM memory has to be released explicitly.
- Many SVG-renderer instances cost a lot of DOM.

I found no 2023–2026 primary source on lottie-web GC pauses.

### Cited Findings
- tweb `SHOULD_RENDER_OFFSCREEN` requires OffscreenCanvas plus ImageBitmap and `!IS_SAFARI` ("Safari default: keep sticker rendering on the main-thread paint"). A localStorage kill switch `noOffscreenCanvas` exists — [tweb shouldRenderOffscreen.ts](https://github.com/morethanwords/tweb)
- tweb: OffscreenCanvas is incompatible with SharedWorker (`IS_SHARED_WORKER_OFFSCREEN_CANVAS_SUPPORTED`), which forces the compositor-worker path — [tweb lottiePlayer.ts](https://github.com/morethanwords/tweb)
- dotlottie worker: needs `worker-src blob:` in the CSP by default, or self-host with `setWorkerUrl` / `setWasmUrl`. The worker must be same-origin, the WASM version must match the package, and the docs say to fall back to `DotLottie` if worker creation fails — [LottieFiles web-worker docs](https://docs.lottiefiles.com/en/runtimes/distributions/js/v0.x/advanced/web-worker.md)
- dotlottie-web WebGPU is labeled "Experimental" in the same post that calls it production-ready, so treat it as progressive enhancement — [LottieFiles blog](https://lottiefiles.com/blog/working-with-lottie-animations/hardware-accelerated-lottie-on-the-web-dotlottie-web-now-ships-webgl-webgpu)
- In our lab, lottie-web SVG used about 510 DOM nodes per copy (20,400 at 40 copies) — `research_notes/2026-11-23-lottie-renderer-benchmark.md`

### Inferences
- For Electron (Chromium) the Safari caveats do not apply. For the browser build, plan a main-thread fallback for Safari, as tweb does.
- GPU-accelerated OffscreenCanvas matters less than expected: the production worker paths are CPU WASM rasterizers that blit 64 px bitmaps.

### Gaps
- No recent primary source quantifying lottie-web GC pauses, or cases where lottie-web's canvas renderer is slower than its SVG renderer for specific files.
- Did not verify Safari's OffscreenCanvas 2D/WebGL version support from a primary source in this pass.
