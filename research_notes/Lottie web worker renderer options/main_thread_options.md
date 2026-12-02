# Main-thread Lottie for chat reactions: options, scaling techniques, and a fallback design (state as of 1 Dec 2026)

**Short version.** Rasterizing on the main thread does not scale to 40 or more simultaneous 60 fps reactions with any library. Our lab collapsed by 40 copies, and no outside source shows otherwise. A main-thread fallback only works if it rasterizes each (reaction, size, frame) **once** and then just blits cached bitmaps from **one shared rAF ticker**, with off-screen pausing and a per-frame time budget. That is what Telegram Web K does on Safari: a WASM worker still rasterizes, and the main thread only does `putImageData` once per frame into a cache canvas and `drawImage` after that. Our repo has no main-thread renderer today. `RendererKind` reserves `'css'`, but only `thorvg-worker` and `static` are registered.

Scope: main thread only. Worker mechanics and worker performance are in the sibling notes `lottie_web_worker_mechanics.md` and `lottie_worker_performance.md`, and they are not repeated here.

---

## 1. Which main-thread options exist, and how does each draw?

### Takeaway
There are four families: lottie-web (SVG, canvas, or the light builds), dotlottie-web `DotLottie` (ThorVG WASM, with CPU+`putImageData`, WebGL2, or WebGPU backends), Skottie/CanvasKit, and the tweb-style hybrid where the worker rasterizes and the main thread blits. For small reactions only two hold up:
- lottie-web canvas, which has a shared-context mode and a single global ticker built in;
- the hybrid / frame-cache approach.

The WebGL backends are capped by Chromium's 16-context limit. WebGPU can share one `GPUDevice` but still needs one canvas context per player.

### Cited Findings

**lottie-web (5.13.0, last published 2025-05-21; effectively in maintenance)**
- Latest npm version is 5.13.0, modified 2025-05-21. — [npm `lottie-web`](https://www.npmjs.com/package/lottie-web) (checked with `npm view` on 1 Dec 2026)
- Renderers are `'svg'`, `'canvas'` and `'html'`. The canvas renderer accepts `rendererSettings.context` ("the canvas context, only support '2d' context") and `clearCanvas`. — [lottie-web README 5.13.0](https://unpkg.com/lottie-web@5.13.0/README.md)
- With `clearCanvas: false` the canvas "is not erased between frames", which is "useful when the canvas context is shared with the rest of the application". This is the hook for drawing many animations into **one** canvas. — [lottie-web wiki: Renderer Settings](https://github.com/airbnb/lottie-web/wiki/Renderer-Settings)
- `progressiveLoad` applies to the SVG renderer only. It "loads dom elements when needed" and "might speed up initialization for large number of elements". It does nothing for canvas. — [README](https://unpkg.com/lottie-web@5.13.0/README.md)
- `goToAndStop(value, isFrame)` is per instance. The global `lottie.goToAndStop(value, isFrame, name)` moves **all** instances if `name` is omitted. `setSubframe(false)` makes playback "respect the original AE fps" instead of updating "on every requestAnimationFrame with intermediate values" (the default is true). `lottie.setQuality('low' | number > 1)` exists "to improve player performance". `lottie.freeze()` / `unfreeze()` exist globally. — [README](https://unpkg.com/lottie-web@5.13.0/README.md)
- **lottie-web already runs one shared rAF loop for all instances.** In `AnimationManager.js`, `resume(nowTime)` loops over `registeredAnimations[i].animation.advanceTime(elapsedTime)` and then calls `window.requestAnimationFrame(resume)` once. — [AnimationManager.js L100-L116](https://github.com/airbnb/lottie-web/blob/master/player/js/animation/AnimationManager.js)
- Canvas `renderFrame(num)` returns early when `renderedFrame === num` and `clearCanvas === true`, and it only clears and redraws when `globalData._mdf` (the dirty flag) is set. With `clearCanvas: false`, `_mdf` is forced true, so **every call fully redraws**. — [CanvasRendererBase.js](https://github.com/airbnb/lottie-web/blob/master/player/js/renderers/CanvasRendererBase.js)
- The light canvas build `lottie_light_canvas.min.js` is about 203 KB minified, against about 306 KB for the full `lottie.min.js`. The light builds drop expressions. — measured with curl on [unpkg lottie-web@5.13.0 build/player](https://unpkg.com/lottie-web@5.13.0/build/player/)

**dotlottie-web `DotLottie` on the main thread (we pin 0.82.1; npm latest is 0.83.2)**
- There are three backends:
  - Software (package root): rasterizes in WASM and needs only a 2D canvas.
  - `@lottiefiles/dotlottie-web/webgl` (WebGL2).
  - `@lottiefiles/dotlottie-web/webgpu`, marked "experimental".

  Each backend ships its own WASM and needs its own `setWasmUrl()`/`preload()`. — [LottieFiles core concepts](https://docs.lottiefiles.com/en/runtimes/distributions/js/v0.x/core-concepts.md), [GPU rendering guide](https://docs.lottiefiles.com/en/runtimes/distributions/js/v0.x/advanced/gpu-rendering.md)
- The GPU backends need an `HTMLCanvasElement`: "No `OffscreenCanvas` or custom render surfaces". They have no worker version. — [GPU rendering guide](https://docs.lottiefiles.com/en/runtimes/distributions/js/v0.x/advanced/gpu-rendering.md)
- WebGPU accepts a `device` option (an existing `GPUDevice`, which "is yours to destroy"). LottieFiles' blog says "Renderers are per canvas. If you're rendering many small animations and care about overhead, share a single GPUDevice across them." So the **device** is shared, but each canvas still has its own context. — [GPU rendering guide](https://docs.lottiefiles.com/en/runtimes/distributions/js/v0.x/advanced/gpu-rendering.md), [LottieFiles blog: WebGL & WebGPU](https://lottiefiles.com/blog/working-with-lottie-animations/hardware-accelerated-lottie-on-the-web-dotlottie-web-now-ships-webgl-webgpu)
- The docs give no `device`-like sharing option for WebGL, which "implies one context per canvas". — [GPU rendering guide](https://docs.lottiefiles.com/en/runtimes/distributions/js/v0.x/advanced/gpu-rendering.md)
- How the installed `DotLottie` 0.82.1 works, from reading `node_modules/@lottiefiles/dotlottie-web/dist/index.js` in our repo:
  - Each instance runs its **own** rAF loop (`_animationLoop` → `_frameManager.requestAnimationFrame`).
  - The software backend presents each frame with `this._context.putImageData(this._cachedImageData,0,0)`.
  - `freezeOnOffscreen` uses one **static, shared** `IntersectionObserver` (`threshold:0`) that calls `freeze()`/`unfreeze()`.
- Performance knobs, from the docs:
  - `devicePixelRatio` (for example `window.devicePixelRatio * 0.75`).
  - `useFrameInterpolation: false`: "redraws only on whole frame changes … for a 30 fps animation, that roughly halves rendering cost".
  - `freezeOnOffscreen: true`.
  - Lazy creation through IntersectionObserver, and `destroy()`.

  The docs publish no instance-count guidance. — [LottieFiles performance guide](https://docs.lottiefiles.com/en/runtimes/distributions/js/v0.x/advanced/performance.md)

**WebGL context limit (applies to dotlottie WebGL and ThorVG WebGL with one context per copy)**
- Chromium limits active WebGL contexts "per render process … to either an arbitrary count (currently 16) or a cumulative pixel count". When either limit is exceeded, "the oldest context will be forcibly lost". — [Chromium code review 14217005](https://codereview.chromium.org/14217005/)
- The Chromium team has "no plans to raise this limit". The `max-active-webgl-contexts` switch exists. — [chromium graphics-dev thread](https://groups.google.com/a/chromium.org/g/graphics-dev/c/fmNedEEAYpA)
- WebKit also recycles contexts past 16 to match other browsers. — [WebKit commit](https://webkit.googlesource.com/WebKit/+/70e10861eb2fbd9d0862fd8702874c25ae5d8bfd%5E%21)

**Skottie / CanvasKit**
- `canvaskit-wasm` latest is 0.42.0 (modified 2026-08-18). — [npm canvaskit-wasm](https://www.npmjs.com/package/canvaskit-wasm) (checked with `npm view`)
- In our lab Skottie used **one shared GL surface** and was the best main-thread option at ×12 (48 anim fps, p95 20 ms). It still fell to 18.6 fps at ×40, with 53 ms average JS per frame. — `research_notes/2026-11-23-lottie-renderer-benchmark.md`

**Telegram Web K main-thread fallback (Safari)**
- `SHOULD_RENDER_OFFSCREEN` requires OffscreenCanvas plus ImageBitmap and `!IS_SAFARI`, commented "Safari default: keep sticker rendering on the main-thread paint (paired with the lottie dedicated-worker fallback in apiManagerProxy)". There is also a `localStorage.noOffscreenCanvas='1'` kill switch. — [tweb `src/lib/lottie/shouldRenderOffscreen.ts`](https://github.com/morethanwords/tweb/blob/master/src/lib/lottie/shouldRenderOffscreen.ts)
- **What "main-thread paint" means in tweb.** The worker still rasterizes, so this is not a full main-thread render.
  - `tlottie.worker.ts` `render()` runs `tlottie.render(handle, frameNo, w, h)` into the WASM heap.
  - It then either calls `createImageBitmap(imageData)` and transfers the `ImageBitmap`, or copies the pixels into a `Uint8ClampedArray` and transfers its `buffer`.
  - Both are sent back as a `TransferableResult`.

  — [tweb `src/lib/lottie/tlottie.worker.ts` L137-L180](https://github.com/morethanwords/tweb/blob/master/src/lib/lottie/tlottie.worker.ts)
- On the main thread, `LottiePlayer.renderFrame2()`:
  - copies pixels into `this.imageData`;
  - for a frame not yet cached, creates a `<canvas>`, calls `putImageData` into it and stores it in `cache.framesNew` (frameNo → canvas);
  - otherwise does `clearRect` + `drawImage(cachedSource)` onto each target canvas. Extra canvases showing the same sticker `drawImage` from canvas[0].

  — [tweb `src/lib/lottie/lottiePlayer.ts` L824-L900](https://github.com/morethanwords/tweb/blob/master/src/lib/lottie/lottiePlayer.ts)
- tweb paces each player with `window.setTimeout` against `frInterval = 1000 / fps / speed * skipDelta`, not rAF. — [lottiePlayer.ts L904-L940, L678](https://github.com/morethanwords/tweb/blob/master/src/lib/lottie/lottiePlayer.ts)
- The last commits touching `lottiePlayer.ts` are "Replace rlottie with tlottie" (2026-07-21) and "Improve cold reaction activation feedback" (2026-07-23). — GitHub API, [tweb commits](https://github.com/morethanwords/tweb/commits/master/src/lib/lottie/lottiePlayer.ts)

### Inferences
- **lottie-web canvas** is the only off-the-shelf player that offers both "one ticker" and "one shared canvas" out of the box. Its cost is JS vector work for every instance on every frame: our lab measured 24 ms/frame at ×12 and 75 ms at ×40. Use it only with frame caching (§2).
- **dotlottie-web `DotLottie` software** is ThorVG raster plus `putImageData` on the main thread. That is our lab's "ThorVG → Canvas2D" row: 22 ms/frame at ×12 and 62 ms at ×40. It adds a separate rAF loop per instance. It is the cheapest fallback to build, since we already ship the package and the WASM, but it collapses like the others unless it is fed from a cache.
- **WebGL per canvas** is unusable past about 14–16 copies; our lab hit the cap at 14. **WebGPU with a shared device** avoids the WebGL context cap, but each player still owns a canvas context and a render pass. WebGPU is "experimental" in dotlottie, and Safari/Firefox support is "still landing". Not a fallback candidate for the web build in Dec 2026, because the fallback exists mainly for Safari.
- **Skottie** is the best "true main-thread vector" renderer at moderate counts thanks to one GL surface. It adds a large WASM payload (size not verified here) and still collapses at 40.
- **tweb's Safari path is a hybrid, not a pure main-thread render.** Copying it means keeping the ThorVG worker for rasterizing and moving only presentation to the main thread.

### Gaps
- No primary source gives the Skottie/CanvasKit WASM size or Skottie multi-instance numbers beyond our lab.
- I did not find whether dotlottie's WebGPU backend batches several players into one command submission. The docs only say "share a single GPUDevice".
- The dotlottie-web hosted perf-test page (Software vs WebGL vs WebGPU vs Skottie) is linked from the README, but I could not get its numbers.

---

## 2. Scaling techniques for 10–100 small looping animations on the main thread

### Takeaway
Rank the techniques by impact:
1. **Rasterize each (reaction, px size, frame) once and blit from a cache.** This turns cost per instance per frame from about 1–2 ms of vector work into a `drawImage` of a 128×128 bitmap.
2. **One shared ticker with a time budget** that skips or degrades instead of running over.
3. **Pause off-screen instances** with one shared IntersectionObserver.
4. **Reduce work per frame**: 30 fps under 100 px on weak devices, a DPR cap, no subframe interpolation.

One shared canvas or atlas helps the most when combined with caching, because it cuts canvas and compositor layer count.

### Cited Findings
- **Frame caching in production (tweb).** `cachingDelta` caches every frame (`Infinity`, "100%") when the scaled sticker is under 100×100 px. Above that it caches 75% (`4`), or 50% (`2`) on Apple devices above 100 px. Caching is keyed by sticker name (`cacheName`) through a shared `framesCache`. — [tweb lottiePlayer.ts L232-L242, L79](https://github.com/morethanwords/tweb/blob/master/src/lib/lottie/lottiePlayer.ts)
- **Lower fps for small sizes (tweb).** `skipRatio = 0.5` (30 fps) applies when `width < 100 && height < 100` on Android, Apple mobile, or Apple non-Safari non-M-series. Desktop Chromium on non-Apple hardware stays at full rate. — [tweb lottiePlayer.ts L208-L220](https://github.com/morethanwords/tweb/blob/master/src/lib/lottie/lottiePlayer.ts)
- **DPR cap for small sizes (tweb).** `getLottiePixelRatio` clamps DPR to [1, 2]. For stickers of 60–90 px it uses `max(1.5, dpr - 1.5)`, which is 1.5 at DPR 2. — [tweb lottiePlayer.ts L49-L61](https://github.com/morethanwords/tweb/blob/master/src/lib/lottie/lottiePlayer.ts)
- **Visibility gating (tweb).** `animationIntersector.ts` owns one `IntersectionObserver` for all players. It also supports `lockGroup`/`onlyOnePlayableGroup` and an idle controller (it pauses when the app is idle unless the group is in `overrideIdleGroups`). — [tweb src/components/animationIntersector.ts](https://github.com/morethanwords/tweb/blob/master/src/components/animationIntersector.ts)
- **Visibility gating (dotlottie).** It uses one static IntersectionObserver with `threshold: 0` for every `freezeOnOffscreen` player (read from installed dist 0.82.1). The docs also recommend lazy creation through IntersectionObserver. — [LottieFiles performance guide](https://docs.lottiefiles.com/en/runtimes/distributions/js/v0.x/advanced/performance.md)
- **A shared ticker is already lottie-web's design.** `AnimationManager.resume` drives all instances from one rAF. — [AnimationManager.js](https://github.com/airbnb/lottie-web/blob/master/player/js/animation/AnimationManager.js)
- **Manual stepping:** `autoplay:false` plus `goToAndStop(frame, true)` per instance, driven by our own clock (lottie-web). For dotlottie, `setFrame()` is what our worker already uses (`lottie-player.ts:14`). — [lottie-web README](https://unpkg.com/lottie-web@5.13.0/README.md)
- **Interpolation off / AE fps:** `setSubframe(false)` (lottie-web) or `useFrameInterpolation:false` (dotlottie) "roughly halves rendering cost" for 30 fps content. — [README](https://unpkg.com/lottie-web@5.13.0/README.md), [LottieFiles perf guide](https://docs.lottiefiles.com/en/runtimes/distributions/js/v0.x/advanced/performance.md)
- **Avoiding per-frame allocation:**
  - dotlottie reuses one `_cachedImageData` for each instance (installed dist).
  - tweb reuses `this.imageData` and the transferred `clamped` buffer (`clamped.set(data)` when one is passed back).

  — [tweb tlottie.worker.ts L152-L170](https://github.com/morethanwords/tweb/blob/master/src/lib/lottie/tlottie.worker.ts)
- **Yielding:** `await scheduler.yield()` lets the browser run pending high-priority work (input) and resumes ahead of other queued tasks. It shipped in Chrome/Edge 129, with a Firefox 142 badge, and is not in Safari, so feature-detect it. — [Chrome for Developers: scheduler.yield](https://developer.chrome.com/blog/use-scheduler-yield)

### Inferences (recommended design for a `'main-thread'` / `'cached-blit'` renderer)
- **Frame cache budget (arithmetic).**
  - A 64 CSS px reaction at DPR 2 is 128×128×4 B = 64 KB per frame, so a 60-frame loop is about 3.8 MB and a 180-frame (3 s @ 60) clip about 11.5 MB.
  - At DPR 1.5 (tweb's rule) that drops to about 36 KB per frame.
  - With about 10 distinct reactions visible, a full cache costs roughly 40–120 MB of GPU/bitmap memory. Cache only `small` loops fully. Stream `big` one-shot effects without caching, or cache 50%, as tweb does.
  - Key the cache by (reactKey, file, pxW, pxH, dpr) and refcount it like tweb's `framesCacheByName`.
- **Fill the cache off the hot path.** Rasterize frames in the existing ThorVG worker, which can return `ImageBitmap`s through `createImageBitmap` / `transferToImageBitmap`, as tweb does. If no worker is available, rasterize on the main thread in `requestIdleCallback`/`scheduler.postTask({priority:'background'})` slices of about 4 ms, showing the static still until the loop is complete.
- **One ticker.** Use a single rAF callback that, for each visible play, computes `frame = floor((now - start) / FRAME_MS) % total` and calls `drawImage(cache[frame])` only if the frame changed. Keep a **budget** of about 4–6 ms per tick. If it runs over, leave the remaining plays on their previous frame (round-robin start index so the same ones are not always starved) and record a "skipped" stat. This fits our existing `RendererStats` interface.
- **Canvas per instance vs one overlay canvas.**
  - Per instance (as now, the host owns its `<canvas>`) is simplest and matches the `PlayRequest.host` contract. The cost is that each canvas is its own compositor layer.
  - One `position:fixed` overlay canvas, drawn at each host's `getBoundingClientRect()`, gives one layer and one clear. But it has to read layout every frame, which forces layout during scroll, and it must track scroll exactly.
  - **Recommendation: keep a canvas per instance.** Revisit only if a trace shows layerization or raster cost dominating.
- **Lower fps.** Our worker comment says "the product floor is 50 fps, so halving is not an option" (`lottie-player.ts:34`). So 30 fps for small sizes contradicts the current product rule. Offer it only as a degrade step when the budget is exceeded, and make it a product decision.
- **Pause off-screen** with one shared IntersectionObserver (the virtualized thread already unmounts far rows), plus `document.visibilityState`. dotlottie's `freezeOnOffscreen` does this for each player.

### Gaps
- I found no published measurement of `drawImage(ImageBitmap)` vs `drawImage(canvas)` vs `putImageData` cost at 128×128 for N instances. Measure in lottie-lab.
- I found no source on GPU memory pressure or eviction behaviour for hundreds of small `ImageBitmap`s in Chromium or Electron.

---

## 3. Hybrid: rasterize in a worker, present on the main thread

### Takeaway
This is exactly tweb's Safari and SharedWorker-compositor path. The worker produces an `ImageBitmap` (or a transferred `Uint8ClampedArray`), and the main thread `drawImage`s it, or calls `putImageData` once into a cache canvas. It is worth using when OffscreenCanvas transfer is unavailable or unreliable (Safari), or when frames are cached and reused across many instances of the same reaction. In Chromium/Electron, drawing straight into a transferred OffscreenCanvas (our current renderer) avoids the main-thread step entirely and is strictly better for uncached playback.

### Cited Findings
- tweb's worker returns `ImageBitmap` frames as transferables when `imageData` is set (`createImageBitmap(this.imageData)`), and raw `Uint8ClampedArray` with its `buffer` transferred otherwise. — [tweb tlottie.worker.ts L137-L175](https://github.com/morethanwords/tweb/blob/master/src/lib/lottie/tlottie.worker.ts)
- tweb's transfer-vs-cache rule: "a cached bitmap must NEVER be transferred (it would detach for every other item sharing the cache) – ship a copy" (`createImageBitmap(staged)`). An uncached bitmap transfers directly. — [tweb tlottie.worker.ts L211-L230](https://github.com/morethanwords/tweb/blob/master/src/lib/lottie/tlottie.worker.ts)
- `ImageBitmapRenderingContext.transferFromImageBitmap(bitmap)` displays the bitmap in a `bitmaprenderer` canvas, and "the ownership of the `ImageBitmap` is transferred to the canvas". It is Baseline "widely available" (since Jan 2020). MDN does not state that it is zero-copy and gives no comparison with `drawImage`. — [MDN transferFromImageBitmap](https://developer.mozilla.org/en-US/docs/Web/API/ImageBitmapRenderingContext/transferFromImageBitmap)
- In Safari, tweb uses dedicated per-tab workers because a module SharedWorker "silently wedges" (blank stickers), and keeps painting on the main thread. — `lottie_worker_performance.md` §2/§5 (sibling note), [tweb shouldRenderOffscreen.ts](https://github.com/morethanwords/tweb/blob/master/src/lib/lottie/shouldRenderOffscreen.ts)

### Inferences
- **`transferFromImageBitmap` cannot be used together with a cache.** It consumes the bitmap, so a cached frame would have to be cloned on every frame. Use `drawImage(cachedBitmap)` into a `2d` canvas for cached frames. Use `transferFromImageBitmap` only for streamed, uncached frames (for example `big` one-shot effects).
- **Per-frame cost of streaming** (not cached): one postMessage plus one bitmap per instance per frame. At 40 × 60 fps that is 2,400 messages/s to the main thread. Without caching, this undoes much of the benefit of the worker. With full caching of `small` loops, the worker sends each frame once and the main thread then only blits, which is how tweb makes the Safari path workable.
- **For our Electron build**, keep `thorvg-worker` (OffscreenCanvas). For the web build on Safari, a "worker raster → main cache → shared-ticker blit" renderer is the right fallback, and it can reuse `reaction-lottie.worker.ts` with a new "render frames N..M as ImageBitmaps" request.

### Gaps
- No measured numbers for postMessage + ImageBitmap transfer per 128×128 frame (also a gap in the sibling note).
- Not verified: whether Safari's `createImageBitmap(ImageData)` in workers has the same cost or quirks.

---

## 4. Jank risks of main-thread rendering in a chat UI

### Takeaway
Every millisecond of Lottie work is a millisecond taken from input handling, React commits, and scroll-linked work. Our lab showed per-frame main-thread JS of 50–115 ms at ×40, which means each rAF is a long task and typing and scrolling stall. The risks are long tasks (poor INP), rAF starvation of React work, and React re-renders tearing down players.

### Cited Findings
- A long task is one that keeps the main thread busy for 50 ms or more. — [W3C Long Tasks API](https://w3c.github.io/longtasks/)
- Long tasks block input. Yielding with `scheduler.yield()` lets input run mid-task and improves INP. — [Chrome for Developers: scheduler.yield](https://developer.chrome.com/blog/use-scheduler-yield)
- Lab numbers for main FPS:
  - At ×12: lottie-web SVG 19, lottie-web canvas 41, ThorVG→Canvas2D 47.
  - At ×40: all main-thread renderers at 5–19 fps.
  - The worker kept main FPS at 60.

  — `research_notes/2026-11-23-lottie-renderer-benchmark.md`
- The SVG renderer creates about 500 DOM nodes per copy (20,400 at ×40), which are restyled and repainted every frame. — same bench note
- dotlottie main-thread vs worker on one complex file (MacBook Air M1, Chrome 148, maintained June 2026):
  - main thread: about 10 fps, CPU "almost always near 100%";
  - `DotLottieWorker`: about 20 fps, page CPU about 0.1%;
  - WebGL: 60 fps.

  An off-screen animation that keeps playing still burned CPU until it was destroyed. — [ics.media: Lottie with JavaScript and optimizing performance](https://ics.media/en/entry/240625/)

### Inferences
- **React interplay.** The renderer must live outside React state: no `setState` per frame, and the ticker writes straight to canvases. Our `ReactionLottie` + `useReactionRenderer` structure already follows this (a page-level renderer singleton, `renderer-context.tsx:5-8`). The risk is remounting `ReactionLottie`. For example, `FramePicker.tsx:151/162` keys on `live.nonce`, which restarts plays and would re-trigger cache fills. With a cache, a remount is cheap.
- **Scroll.** rAF callbacks run before style/layout/paint in every frame. A 10 ms ticker therefore directly cuts the time left for scroll-linked layout in the virtualized thread. Keep the ticker budget at 4–6 ms, and pause animation during fast scroll or typing bursts if traces show contention. tweb's idle controller and `lockGroup` are the precedent.
- **Init spikes.** The lab measured init of 1.1–4.4 s for ×12–×40 on the main thread. Parsing JSON and building scene graphs on the main thread is itself a long task, so do it lazily, one instance per idle slice.

### Gaps
- No measurement yet of INP or keypress latency in our Electron app while N main-thread reactions play. The next lab run should record a Performance trace with input events.

---

## 5. Published numbers for N main-thread Lottie instances

### Takeaway
Almost none are public. The only multi-instance main-thread numbers found are our own lab's (23 Nov 2026). External sources give single-animation numbers (ics.media) or vendor claims without figures.

### Cited Findings
- Our lab (Chrome 157, DPR 2, 64 px, one reaction, one 3 s run), anim fps at ×1 / ×12 / ×40:

  | Renderer | ×1 | ×12 | ×40 |
  |---|---|---|---|
  | lottie-web SVG | 52 | 19 | 5.2 |
  | lottie-web canvas | 44 | 35 | 12 |
  | ThorVG→Canvas2D (≈ dotlottie software on main) | 54 | 39 | 15 |
  | Skottie | 47 | 48 | 19 |
  | ThorVG WebGL (capped at 14 copies) | — | 45 | 50 |

  — `research_notes/2026-11-23-lottie-renderer-benchmark.md`
- One complex dotlottie file on main thread: about 10 fps and about 100% CPU (M1, Chrome 148, June 2026). — [ics.media](https://ics.media/en/entry/240625/)
- A non-authoritative DEV.to guide says "SVG for quality, Canvas for 6+ simultaneous animations". It gives no data, so treat it as opinion. — [DEV Community Lottie optimization guide 2025](https://dev.to/fazalshah/lottie-animation-performance-the-complete-optimization-guide-2025-3e6h)

### Inferences
- Linear extrapolation from the lab (about 1.5–2 ms of main-thread JS per instance per frame for canvas or ThorVG→Canvas2D) suggests that **uncached** main-thread rendering stays within a 6 ms budget only up to about **3–4 simultaneously animating** reactions. Beyond that a frame cache is required. This is an inference from one sample and needs measuring.

### Gaps
- No public numbers for cached-blit players (tweb Safari path) at N instances.
- No Electron-specific numbers. All lab data comes from Chrome in a browser.

---

## 6. Does our renderer factory already have a main-thread renderer?

### Takeaway
No. The factory registers only `thorvg-worker` (the default) and `static`. `'css'` is declared in `RendererKind` and `KINDS` but has no maker, so `?reactionRenderer=css` silently falls back to `StaticRenderer` with a `reaction-renderer-fallback` log. Adding a main-thread renderer means one class plus one `register(...)` call, plus adding its name to `RendererKind`/`KINDS`.

### Cited Findings (repo, read-only, main @ c4dedbb9)
- `frontend/src/renderer/features/chat/adapters/reaction-anim/renderer.ts:5`: `RendererKind = 'thorvg-worker' | 'css' | 'static'`. The header comment (lines 1-3) anticipates "a CSS renderer, for benchmarking".
- `frontend/src/renderer/features/chat/adapters/reaction-anim/renderer-factory.ts:4` lists `KINDS`. Lines 29 (`DEFAULT = 'thorvg-worker'`), 37-46 (`create` falls back to `StaticRenderer`) and 49-55 (`fromEnvironment`: `?reactionRenderer=` → `VITE_REACTION_RENDERER` → default) cover selection. Lines 64-65 hold the only two `register` calls.
- `frontend/src/renderer/features/chat/adapters/reaction-anim/thorvg-worker-renderer.ts:46` sets `SMALL_CAP = 40`. Lines 66-70 hold the class doc: "dotlottie-web (ThorVG) in a small pool of module workers … transfers [the canvas] to the worker".
- `frontend/src/renderer/features/chat/adapters/reaction-anim/reaction-lottie.worker.ts:1,9-14` uses plain `DotLottie` (not `DotLottieWorker`) inside our own worker.
- `frontend/src/renderer/features/chat/adapters/reaction-anim/lottie-player.ts:34-35`: `FPS = 60`, "the product floor is 50 fps, so halving is not an option". Pacing is `setTimeout`-based per play (`timer` field, line 42), not rAF.
- `frontend/src/renderer/features/chat/presentation/reactions/renderer-context.tsx:5-8` holds one page-level renderer singleton, made from the environment.
- `frontend/package.json` pins `@lottiefiles/dotlottie-web` 0.82.1, and lottie-web is not a dependency.

### Inferences
- The cheapest main-thread renderer to add is `DotLottie` (software) on the host `<canvas>`, since the package and WASM are already bundled. Add frame caching and one shared ticker on top, or it will collapse as in the lab. The better fallback for Safari web is the tweb-style hybrid: reuse the existing worker for rasterizing into `ImageBitmap`s, then cache and blit on the main thread.
- The `PlayRequest`/`PlayHandle`/`RendererStats` interface already fits either design. `refused` can count budget drops, and `SMALL_CAP` should be shared.

- `frontend/src/main/adapters/security/csp.ts:7-9,22`: `script-src` already includes `'wasm-unsafe-eval'` for the page. It was added for the worker, but `script-src` also applies to the document, so the Electron CSP does not block main-thread WASM.

### Gaps
- The web (browser) build's CSP and headers were not checked for main-thread WASM.
