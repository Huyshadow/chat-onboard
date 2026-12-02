# Keep ThorVG workers, add lottie-web as challenger

**Short answer.** Yes, lottie-web can run in a Web Worker, but the only shape that fits our CSP and Trusted Types is our *own* module worker loading the `lottie_light_canvas` build onto a transferred OffscreenCanvas. lottie-web's packaged `lottie_worker.js` starts a `blob:` worker and the full build needs `eval`, so both are blocked. ThorVG in our worker pool should stay the default: it was the only renderer at 60 fps with 40 copies in our benchmark, and it is the best-maintained engine. A lottie-web worker is worth adding as a second engine to benchmark against and to check custom reacts with, not as a replacement. On the main thread, the only design that scales is to rasterize each frame once, cache it, and blit from one shared ticker. Every uncached main-thread renderer collapsed by 40 copies.

Researched 1 Dec 2026. Repo paths are relative to `frontend/`, and `RA/` means `src/renderer/features/chat/adapters/reaction-anim/`.

## Details

The rest of this report backs up that answer in five parts. lottie-web 5.13.0 is effectively frozen: its last master commit was in Nov 2024, it has 863 open issues, and no mainstream wrapper uses its worker build ([GitHub airbnb/lottie-web](https://github.com/airbnb/lottie-web/commits/master), [npm](https://www.npmjs.com/package/lottie-web?activeTab=versions)). Shipping a lottie-web worker therefore means owning a small adapter and accepting known gaps (images, web fonts, luma mattes). In exchange, roughly 90% of our current worker plumbing can be reused unchanged. The competing engines split cleanly. DotLottieWorker would take our frame clock away. Raw ThorVG adds nothing over dotlottie-web. Skottie is about 6× larger and was slower at 40 copies. rlottie is deprecated. tlottie, the Rust engine Telegram moved to in July 2026, is the one real challenger, and it should be benchmarked before it is adopted. The recommended order is: generalize the worker renderer, add `lottie-web-worker`, add a cached main-thread renderer for browsers without a usable worker path, then trial tlottie in lottie-lab.

## lottie-web runs in a worker only through our own module worker

lottie-web has shipped real worker support since **5.8.0 (Nov 2021)** as `build/player/lottie_worker.js`. You import it on the main thread. It builds a worker from `new Blob(['(' + fn.toString() + '())'])`, transfers the canvas with `transferControlToOffscreen()`, and runs lottie's normal `requestAnimationFrame` loop inside the worker with a faked `document` and `window` ([worker_wrapper.js](https://github.com/airbnb/lottie-web/blob/master/player/js/worker_wrapper.js)). The design has three limits for us. First, it creates **exactly one worker per page** and puts every animation into it, with no pool option. Second, the proxy API is fire-and-forget, with no acks or Promises. Third, it calls worker `requestAnimationFrame` with no fallback, which needs Chrome 69, Firefox 99 or Safari 16.4 ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/DedicatedWorkerGlobalScope/requestAnimationFrame)). Before Safari 16.4 the player stalled after its first frame ([#2922](https://github.com/airbnb/lottie-web/issues/2922)).

The same file has three modes, and only one of them offloads anything. With **canvas + OffscreenCanvas**, both the vector math and the rasterizing happen in the worker. In **SVG mode**, the worker computes the frame but posts an `SVGupdated` diff every frame for the main thread to apply as DOM changes. That gives no relief, and the unfiltered `setAttribute` replay is an open DOM-XSS report ([#3196](https://github.com/airbnb/lottie-web/issues/3196)). The **proxy-canvas fallback** replays only some 2D calls, so from reading the code, strokes and text would break. The separate `lottie.useWebWorker(true)` flag only moves JSON pre-processing into a worker, and its minified builds are broken ([#3080](https://github.com/airbnb/lottie-web/issues/3080)).

Inside a worker, the canvas renderer has real holes:

- **Image layers are broken.** A proxy `<img>` reaches `drawImage` and throws ([#3036](https://github.com/airbnb/lottie-web/issues/3036)).
- **Web fonts fail quietly** ([#2999](https://github.com/airbnb/lottie-web/issues/2999)).
- **Luma mattes are skipped on purpose** (`!document._isProxy` guard).
- **Canvas effects are limited to transform effects.** Tint, fill, stroke, blur and drop shadow are registered only for the SVG renderer.

Plain vector reactions avoid all of these. Our scan of the 30 built-in reaction files found no expressions, no text layers, no effects and 2 track mattes. Whether those 2 are luma mattes needs checking. User-uploaded custom reacts (PR #232) can contain anything.

CSP and Trusted Types settle which build we can use. Our desktop CSP is `script-src 'self' 'wasm-unsafe-eval'` and `worker-src 'self'`, with Trusted Types in packaged builds (`src/main/adapters/security/csp.ts:7-9,29,38-40`). That rules out the packaged `lottie_worker`, because it starts a `blob:` worker. It also rules out the full build, because expressions run through `eval(...)` and would need `unsafe-eval`. What remains is to import `lottie-web/build/player/lottie_light_canvas` (203 KB minified, no `eval`) into **our own** Vite module worker, loaded through the existing `trustedWorkerUrl()` policy. Before the import we install a small `document`/`window` shim, as lottie-web's own wrapper does, and pass `rendererSettings.context = canvas.getContext('2d')`. Going this way also avoids the `fn.toString()` minification bug ([#2748](https://github.com/airbnb/lottie-web/issues/2748)), which only affects the packaged worker. The cost is that expressions are dropped silently in custom reacts.

## Off-thread raster wins; the engine inside is the second lever

Our own lottie-lab run (Chrome 157, DPR 2, 64 px Red Heart) gives the baseline. At 40 copies, **ThorVG in 4 workers held 60/60 fps**. The best main-thread renderer, Skottie, reached 18.6 fps. lottie-web Canvas2D reached 12 fps at 75.5 ms of JS per frame, and lottie-web SVG reached 5 fps with 20,400 DOM nodes ([benchmark note](../research_notes/2026-11-23-lottie-renderer-benchmark.md)). Two caveats apply. The worker figure counts player frame events, not presented frames. And all figures come from a single sample.

No neutral public benchmark compares lottie-web with WASM engines in workers. The strongest outside evidence is production code. Telegram Web K renders stickers in a pool of **min(4, cores)** workers, routes each sticker to a worker by name hash so its frame cache is reused, and on **21 Jul 2026 replaced rlottie with tlottie** ([tweb](https://github.com/morethanwords/tweb)). tlottie's author reports native 64 px frame times **12–36% faster than ThorVG** on the packs sampled ([tlottie macOS benchmarks](https://dkaraush.github.io/tlottie/benchmarks/macos.html)). These are native numbers published by the author, not WASM-in-browser numbers.

| Option | Fit for our worker pool | Main risk | Verdict |
|---|---|---|---|
| ThorVG via dotlottie-web `DotLottie` (current, 0.82.1) | Already in place; WASM is same-origin via `setWasmUrl` | 1.23 MB WASM, compiled once per worker | Keep as default |
| lottie-web light canvas in our own worker | Reuses the pool, protocol and clock; no WASM | Frozen upstream; about 1.9 ms per copy per frame at 64 px (from the lab's main-thread figure), so 2 workers likely miss the 50 fps floor at 40 copies | Add as challenger and parity check |
| `DotLottieWorker` | Only `workerId` grouping is new; `setWorkerUrl()` arrived Sept 2026 ([dotlottie-web](https://github.com/LottieFiles/dotlottie-web)) | Runs its own playback loop, replacing our fixed 60 fps clock and frames/ms stats; internal `new Worker(string)` is untested under Trusted Types | Skip |
| Raw ThorVG (`@thorvg/lottie-player` 1.1.4) | `sw-lite` 259 KB has no fonts or expressions; `thread` needs cross-origin isolation ([npm](https://www.npmjs.com/package/@thorvg/lottie-player)) | No documented worker API | Only to cut size later |
| Skottie / CanvasKit 0.42.0 | 7.3 MB WASM ([npm](https://www.npmjs.com/package/canvaskit-wasm)) | 18.6 fps at 40 copies in our lab | Skip |
| rlottie | "deprecated and will be archived", no security support ([Samsung/rlottie](https://github.com/Samsung/rlottie)) | Unsafe with untrusted custom JSON | Skip |
| tlottie (Telegram) | 521 KB SIMD WASM plus a no-SIMD build; worker pool proven in tweb ([tlottie](https://github.com/dkaraush/tlottie)) | Repo is 5 months old; feature coverage (expressions, text, effects) undocumented | Benchmark in lottie-lab first |

The WebGL backends drop out early. Chromium force-loses the oldest context beyond **16 active WebGL contexts** ([Chromium review](https://codereview.chromium.org/14217005/)), and our lab capped out at 14. dotlottie's GPU backends cannot run in a worker at all ([LottieFiles GPU guide](https://docs.lottiefiles.com/en/runtimes/distributions/js/v0.x/advanced/gpu-rendering.md)).

## Our worker owns its clock, so a lottie-web worker is mostly an adapter

Today the main thread sends only three messages: `play {id, canvas, src, width, height, dpr, loop}`, `stop` and `still`. The worker sends back `ended {frames, ms}`, `failed` or a still PNG (`RA/protocol.ts:7-18`).

The page side is `ThorvgWorkerRenderer`. On each play it creates a fresh `<canvas>` sized `width×dpr`, transfers it, and posts it to one of **2 lazily started module workers** picked round-robin. It also:

- caps small plays at **40** and allows one big group at a time;
- skips plays under `prefers-reduced-motion`;
- waits up to 1 s on stop for a handshake;
- recreates a worker that died (`RA/thorvg-worker-renderer.ts:46,91,110-225`).

Inside the worker, `createLottiePlayer` turns off dotlottie's own loop (`autoplay:false`, `freezeOnOffscreen:false`). It ticks each play with a deadline-corrected `setTimeout` at a fixed 60 fps and calls `setFrame(elapsed × rate)` on each tick. It caches the JSON text per source (`RA/lottie-player.ts:34-157`).

Loading and versioning come for free from Vite. The worker (`?worker&url`) and the WASM (`?url&no-inline`) are content-hashed, same-origin files, served on desktop by the `app://` protocol with the `application/wasm` MIME type. A rebuild renames both, so there is no stale-cache problem.

Two parts are missing. The worker has no frame cache, so every play re-renders. It also has **no off-screen or hidden-window pause**: no IntersectionObserver, no `visibilitychange` and no pause message. Short one-shot reactions hide this gap, but looping plays keep ticking until their component unmounts. Telegram Web K pauses its `setTimeout` clocks explicitly on `visibilitychange`, because it does not rely on worker timers being throttled ([tweb](https://github.com/morethanwords/tweb)). We have not checked whether Chromium or Electron throttles our worker timers when the window is hidden.

The factory comment says it plainly: "a new renderer is one class plus one `register(kind, …)` call" (`RA/renderer-factory.ts:24-26`). The engine seam is equally narrow. `LottieAnimation` is just `isLoaded`, `totalFrames`, `duration`, `setFrame`, three events and `destroy`, behind `LottiePlayerDeps.create` (`RA/lottie-player.ts:7-32`).

A lottie-web worker therefore reuses unchanged the protocol, pool, caps, stop handshake, Trusted Types URL factory, app protocol, load bench and e2e harness, as well as the 60 fps clock and fetch cache. The new code is small:

- a new worker entry with the shim and the `lottie_light_canvas` import;
- an adapter that maps `setFrame` to `goToAndStop(f, true)`, `DOMLoaded` to `load`, `data_failed` to `loadError`, and `error` to `renderError`;
- a refactor that turns `ThorvgWorkerRenderer` into a `WorkerLottieRenderer(kind, makeWorker)` base class, since `makeWorker` is already injectable;
- one new `RendererKind`.

Stills for custom-react upload can stay on ThorVG.

## Main-thread fallback must cache frames, not render them

Every library collapses when it renders vectors on the main thread for 40 copies. At 12 copies, lottie-web canvas already cost 24 ms of JS per frame and ThorVG→Canvas2D (the same as dotlottie's software `DotLottie`) cost 22 ms ([benchmark note](../research_notes/2026-11-23-lottie-renderer-benchmark.md)). Any task of 50 ms or more is a long task that blocks input ([W3C Long Tasks](https://w3c.github.io/longtasks/)). An independent test saw one complex dotlottie file at about 10 fps and near 100% CPU on the main thread, against 20 fps and about 0.1% page CPU in `DotLottieWorker` ([ics.media](https://ics.media/en/entry/240625/)). Extrapolating from our lab, uncached rendering fits a 4–6 ms budget for only **3–4 reactions animating at once**.

Telegram Web K shows the design that works. On Safari it keeps painting on the main thread, and the `!IS_SAFARI` gate has a `noOffscreenCanvas` kill switch ([shouldRenderOffscreen.ts](https://github.com/morethanwords/tweb/blob/master/src/lib/lottie/shouldRenderOffscreen.ts)). Even on that path the worker still does the rasterizing and returns `ImageBitmap`s. The main thread `putImageData`s each frame **once** into a per-sticker cache and `drawImage`s from the cache after that. Stickers under 100×100 px are cached in full ([lottiePlayer.ts](https://github.com/morethanwords/tweb/blob/master/src/lib/lottie/lottiePlayer.ts)).

For us, a main-thread renderer should therefore do six things:

1. Keep one shared rAF ticker with a 4–6 ms budget that leaves over-budget plays on their last frame, rotating which plays get skipped.
2. Keep a refcounted frame cache keyed by (reactKey, file, px, dpr).
3. Keep one `<canvas>` per host, which preserves the `PlayRequest.host` contract.
4. Pause through one shared IntersectionObserver and `visibilityState`.
5. Fill the cache from the existing ThorVG worker when one is available, or from `DotLottie` on the main thread in idle slices of about 4 ms, showing the static still until the cache is full.
6. Do all of this outside React state.

The cost is memory. At DPR 2 a 64 px frame is 64 KB, so a 60-frame loop is about 3.8 MB. Cache small loops in full and stream big one-shot effects. Cached frames must be drawn with `drawImage`, not `transferFromImageBitmap`, because transferring a bitmap consumes it ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/ImageBitmapRenderingContext/transferFromImageBitmap)).

## Add renderers in this order, and measure presented frames

| # | Renderer kind | What it is | Why at this point |
|---|---|---|---|
| 0 | (refactor) | `WorkerLottieRenderer(kind, makeWorker)` base, plus `pause`/`resume` messages driven by IntersectionObserver and `visibilitychange` | No behavior change; closes the off-screen gap for every worker engine |
| 1 | `lottie-web-worker` | `lottie_light_canvas` in our own module worker, exact pin 5.13.0, selected by `?reactionRenderer=` / `VITE_REACTION_RENDERER` | About 3 small files; answers the lottie-web question with data and gives a second engine for custom-react parity; not the default |
| 2 | `main-cached` | Shared-ticker blit from a frame cache, filled by `DotLottie` in idle slices | Replaces `StaticRenderer` as the fallback when `Worker`/OffscreenCanvas creation fails; first check whether `thorvg-worker` already works on WebKit, since its `setTimeout` clock does not need worker rAF |
| 3 | `worker-raster-main-blit` | ThorVG worker returns `ImageBitmap`s that feed renderer #2's cache | Only if Safari/WebKit traces show OffscreenCanvas problems, as in tweb |
| 4 | `tlottie-worker` (lab first) | tlottie WASM behind the same `LottieAnimation` seam | Only if lottie-lab shows a clear win in the browser and our assets render correctly |

The unused `css` kind should be registered or deleted. Today it silently falls back to static.

lottie-lab needs one change before it can answer these questions: it has **no lottie-web-in-worker variant** and **no cached-blit variant**, so add both (and tlottie). Then measure these in the next run:

- **Presented and dropped frames from a Chrome Performance trace**, not player frame events.
- **Keypress and INP latency** while N reactions play.
- **Worker count**: sweep 1, 2 and 4 to see whether lottie-web needs more than our 2 workers to hold the **50 fps floor** at 40 copies.
- **DPR**: 1, 1.5 and 2.
- **Timing**: init and first-frame time per engine, including WASM compile in each worker.
- **Memory**: heap and memory per worker and per instance, including cache memory for main-cached.
- **Visual parity**: a diff of all 30 built-in files plus sample custom reacts with luma mattes, images and text, compared against ThorVG.
- **Hidden-window behavior**: what our worker clock does while the window is hidden.
- **Platforms**: Electron and WebKit runs as well as Chrome, using the Sample set with at least 3 repeats.

## Conclusion

The main lever is **where pixels are rasterized and how often**, not which Lottie library is used. Telegram moved from one WASM-in-worker engine to a faster one. It never moved to lottie-web or to GPU paths, and its Safari fallback still rasterizes off the main thread. A lottie-web worker is cheap for us because our clock already sits above the engine: the engine is a swappable `setFrame` target. That same separation is why `DotLottieWorker` is a step backwards.

Two things are still unknown, and both need testing before a decision. One is whether lottie-web's JS rasterizer, spread across 2 workers, can hold the 50 fps floor at 40 copies. The arithmetic says it cannot. The other is whether tlottie's native speed lead over ThorVG still holds in the browser.
