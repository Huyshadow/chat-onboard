# lottie-web (airbnb/bodymovin) inside a Web Worker: mechanics, limits, maturity

Research date: 1 Dec 2026. Primary evidence is the published npm tarball `lottie-web@5.13.0` (unpacked and read locally: `build/player/lottie_worker.js`), the npm registry, the GitHub API for airbnb/lottie-web, and MDN browser-compat-data 8.1.11 (26 Nov 2026). Line numbers below refer to `build/player/lottie_worker.js` in 5.13.0.

## 1. What worker support ships, since when, and maintenance status

### Takeaway
lottie-web 5.13.0 (latest, npm-published 21 May 2025) ships one real worker player: `build/player/lottie_worker.js` (+ `.min.js`). `lottie_canvas_worker.js` is a byte-identical copy of it in 5.13.0. The wrapper appeared in 5.8.0 (Nov 2021). The repo is in low-maintenance mode: the last commit on master is from Nov 2024, and worker bugs from 2023 to 2026 are still open.

### Cited Findings
- npm `latest` = 5.13.0, published 2025-05-21. The previous release was 5.12.2 (2023-06-13). — [npm registry: lottie-web](https://www.npmjs.com/package/lottie-web?activeTab=versions)
- `build/player/` in 5.13.0 contains `lottie_worker.js`, `lottie_worker.min.js`, `lottie_canvas_worker.js` and `lottie_canvas_worker.min.js`. `cmp` shows `lottie_worker.js` and `lottie_canvas_worker.js` are identical, 656,409 bytes each; the min build is 316,362 bytes. There is no `.d.ts` for the worker builds and no esm/cjs variant. `package.json` has `main: build/player/lottie.js` and no `exports` map. — [unpkg file listing lottie-web@5.13.0/build/player](https://unpkg.com/browse/lottie-web@5.13.0/build/player/)
- The build script is `rollup -c && node tasks/build_worker`, and the source is `player/js/worker_wrapper.js`. — [lottie-web package.json](https://github.com/airbnb/lottie-web/blob/master/package.json), [player/js/worker_wrapper.js](https://github.com/airbnb/lottie-web/blob/master/player/js/worker_wrapper.js)
- History, from unpkg listings:
  - 5.6.x to 5.7.14 ship only `lottie_canvas_worker.js`. In those versions it is a plain canvas build meant to be loaded with `new Worker()`: it has a setTimeout rAF polyfill and no proxy wrapper, and contains no `transferControlToOffscreen`.
  - 5.8.0 (2021-11-08) is the first version with `lottie_worker.js` and the main-thread wrapper that calls `transferControlToOffscreen`. — [unpkg 5.7.14](https://unpkg.com/lottie-web@5.7.14/build/player/lottie_canvas_worker.js), [unpkg 5.8.0](https://unpkg.com/lottie-web@5.8.0/build/player/lottie_worker.js)
  - A 2021 issue shows the old file failing when loaded straight into a Worker. — [#2414](https://github.com/airbnb/lottie-web/issues/2414)
- Worker fixes merged after 5.8:
  - [#2783](https://github.com/airbnb/lottie-web/pull/2783): pass your own canvas (2022)
  - [#2792](https://github.com/airbnb/lottie-web/pull/2792): blur and resize fix (2022)
  - [#2919](https://github.com/airbnb/lottie-web/pull/2919): setLoop (Jan 2023)
  - [#2969](https://github.com/airbnb/lottie-web/pull/2969) and [#2971](https://github.com/airbnb/lottie-web/pull/2971): isPaused and extra props (Apr 2023)
  - [#3015](https://github.com/airbnb/lottie-web/pull/3015): resetSegments (Jul 2023)
- Repo state (GitHub API, 1 Dec 2026):
  - not archived, 863 open issues, `pushed_at` 2025-09-01
  - newest master commit 2024-11-19 ("Merge pull request #3133 … version 5.13.0")
  - community PRs are still being opened (for example #3223 on 2026-11-21 and #3209) but are not merged — [GitHub airbnb/lottie-web commits](https://github.com/airbnb/lottie-web/commits/master)
- Separate and often confused: Chromium's `third_party/lottie/lottie_worker.js` is a Chromium-authored worker wrapper around an old lottie-web (5.5.2 per README.chromium). Its message API differs: `{canvas, animationData, drawSize, params:{loop,autoplay}}` in, then `control:{play,stop}`, with events `initialized/playing/paused/stopped/completed/resized` coming back. It is not the npm build. Issue #3090 is a user mixing the two. — [Chromium third_party/lottie](https://chromium.googlesource.com/chromium/src/third_party/+/master/lottie/), [#3090](https://github.com/airbnb/lottie-web/issues/3090)

### Inferences
- In practice the worker path is frozen at 5.13.0 code. Do not expect upstream fixes. Plan to vendor or patch it.
- With no typings and no ESM entry, a TS/Vite project imports it as `lottie-web/build/player/lottie_worker` and has to add its own type shim.

### Gaps
- No official CHANGELOG entry or doc page describing `lottie_worker` was found. The README has no "worker" mention. Behaviour here comes from reading the code.

## 2. Exact API: loading, OffscreenCanvas transfer, playback loop, events

### Takeaway
You do not write the worker yourself. You import `lottie_worker.js` on the main thread, which starts its own Worker from a Blob URL, and call the usual `lottie.loadAnimation({container|rendererSettings.canvas, renderer:'canvas', animationData|path, loop, autoplay})`. The wrapper calls `canvas.transferControlToOffscreen()`, posts the canvas to the worker, and the worker runs lottie's normal `requestAnimationFrame` loop on `self`. The returned object is a thin async proxy, and only `loadAnimation` is exported.

### Cited Findings (all from lottie-web 5.13.0 `build/player/lottie_worker.js`, source `player/js/worker_wrapper.js` — [worker_wrapper.js](https://github.com/airbnb/lottie-web/blob/master/player/js/worker_wrapper.js))
- Worker creation (L17619-17622):
  - `createWorker(fn)` builds `new Blob(['(' + fn.toString() + '())'])` → `URL.createObjectURL` → `new Worker(url)`.
  - `var workerInstance = createWorker(workerContent)` runs once at module load, so there is one worker per page, shared by every animation.
  - The public object is `lottiejs = { loadAnimation }` and nothing else. The global `lottie.*` controls (setSpeed for all, `freeze`, `searchAnimations`, and so on) are absent.
- Inside the worker, lottie runs against fake globals (L270-292):
  - `var window = self;`
  - `document = { createElementNS, createElement, getElementsByTagName: () => [], body, _isProxy: true }`
  - Elements are `ProxyElement`s that record attribute and style changes. `<canvas>` elements are `CanvasElement`s whose 2D context records draw "instructions".
- Main-thread `loadAnimation` (L17966-18096):
  - It resolves `path` with `fetch(path).then(r => r.json())` on the main thread before posting.
  - For `renderer: 'canvas'`: if no `rendererSettings.canvas` is given, it creates a `<canvas>` inside `container` sized `offsetWidth * devicePixelRatio`.
  - Then: `if (typeof OffscreenCanvas === 'undefined')` → proxy fallback (see §3). Otherwise `transferCanvas = canvas.transferControlToOffscreen()`, which is skipped if you already passed an OffscreenCanvas.
  - The canvas goes into the transfer list of `workerInstance.postMessage({type:'load', payload:{params, id}}, transferedObjects)`.
- Worker side `loadAnimation` (L17408-17531): for canvas it does `params.rendererSettings.context = canvas.getContext('2d')` and then `lottie.loadAnimation(params)`, which is the full lottie build including the canvas, html and svg renderers.
- Playback loop: the animationManager uses `window.requestAnimationFrame(resume)` / `(first)` (L2512, L2519, L2584). In the worker `window === self`, so it needs `DedicatedWorkerGlobalScope.requestAnimationFrame`. The 5.13.0 worker bundle has no setTimeout fallback (only 3 rAF call sites, none guarded).
- Worker rAF support per MDN BCD 8.1.11: Chrome/Edge 69/79, Firefox 99, Safari 16.4. — [MDN DedicatedWorkerGlobalScope.requestAnimationFrame](https://developer.mozilla.org/en-US/docs/Web/API/DedicatedWorkerGlobalScope/requestAnimationFrame)
  - Before Safari 16.4 the worker player stalled after the first frame (`window.requestAnimationFrame is not a function`). The maintainer said in 2023 "I'll add a polyfill", but none ships in 5.13.0. — [#2922](https://github.com/airbnb/lottie-web/issues/2922)
- OffscreenCanvas, `transferControlToOffscreen` and `OffscreenCanvasRenderingContext2D`: Chrome 69, Firefox 105, Safari 16.4. — [MDN OffscreenCanvas](https://developer.mozilla.org/en-US/docs/Web/API/OffscreenCanvas), [MDN transferControlToOffscreen](https://developer.mozilla.org/en-US/docs/Web/API/HTMLCanvasElement/transferControlToOffscreen)
- Proxy methods posted to the worker:
  - `play`, `pause`, `stop`, `setSpeed`, `setDirection`, `setLoop`, `goToAndStop`, `goToAndPlay`, `playSegments`, `setSubframe`, `resetSegments` (#3015), `addEventListener`, `removeEventListener`, `destroy`, `resize(w,h)`, `updateDocumentData`
  - All are fire-and-forget `postMessage`s with no Promise and no ack (L17871-18045).
  - `resize()` with no args sends `container.offsetWidth * devicePixelRatio` (L18027-18035).
- Events back to the main thread:
  - The worker posts `DOMLoaded`, carrying `totalFrames`, `frameRate`, `firstFrame`, `currentFrame`, `playDirection`, `isSubframeEnabled`, `currentRawFrame` and `timeCompleted`, plus `playing`/`paused` (to mirror `isPaused`) and `event`.
  - `addEventListener(name, cb)` registers a worker-side listener that posts `{type:'event', callbackId, argument: arguments[0]}`, so every subscribed event (for example `enterFrame`, `complete`, `loopComplete`) costs one postMessage per firing. Listeners added before load are queued in `pendingCallbacks` (L17672-17694, L17530-17580).
  - Main-thread fields such as `currentFrame` are only updated on `DOMLoaded` and, for SVG mode, on each `SVGupdated`. In OffscreenCanvas mode nothing updates `currentFrame` after load (inference from the handler table at L17820-17828: `CanvasUpdated` is only emitted by the proxy-canvas fallback).
- Known API bugs:
  - `DOMLoaded` callback fires before `totalFrames` etc. are set on the proxy (open). — [#3163](https://github.com/airbnb/lottie-web/issues/3163)
  - `stop()` behaves differently from the main build (open). — [#2988](https://github.com/airbnb/lottie-web/issues/2988)
  - The old `isPaused` mismatch was fixed by [#2969](https://github.com/airbnb/lottie-web/pull/2969).

### Inferences
- In Electron (Chromium ≥ 69) every prerequisite exists: worker rAF, OffscreenCanvas and 2D context. Safari < 16.4 and Firefox < 105 fall to the proxy path described in §3.
- Because the worker uses rAF on its own clock, frame pacing is vsync-driven in Chromium. A hidden or occluded window throttles it the same way main-thread rAF is throttled (not verified for Electron `backgroundThrottling:false`).

### Gaps
- No official sample exists. Issue #3090 asks "Is there any sample to show how to use lottie_worker?" and got no answer. — [#3090](https://github.com/airbnb/lottie-web/issues/3090)

## 3. Which mode is which: OffscreenCanvas vs proxy-canvas vs "SVG computed in worker, DOM on main"

### Takeaway
One file holds three modes:
- (a) **canvas + OffscreenCanvas**: computing and rasterizing both happen in the worker, and the main thread does nothing per frame.
- (b) **svg**: the worker computes and records DOM mutations, then posts an `SVGupdated` diff on every frame. The main thread applies `setAttribute`/`style` to a real SVG tree, so DOM work stays on the main thread.
- (c) **canvas without OffscreenCanvas**: the worker records 2D-context calls and posts `CanvasUpdated` instruction lists, which the main thread replays.

Separately, `lottie.useWebWorker(true)` in the normal `lottie.js` only moves JSON data pre-processing into a worker. It is not rendering.

### Cited Findings (lottie-web 5.13.0 `lottie_worker.js`)
- (b) SVG mode (L17414-17416, L17464-17492):
  - The worker sets `params.container = document.createElement('div')`, a ProxyElement.
  - On `DOMLoaded` it posts `SVGloaded` with the serialized tree. On each `drawnFrame` it walks every element and posts `SVGupdated {elements:[{id, styles, attributes, elements, textContent}], currentTime}`.
  - The main thread rebuilds the tree with `createTree()` (`document.createElementNS` + `setAttribute`) and applies the diffs (L17638-17760).
- Security: `createTree()` applies every serialized attribute with `setAttribute` and no filter. An open 2026 report says this is a DOM-XSS vector separate from the expression `eval` XSS. — [#3196](https://github.com/airbnb/lottie-web/issues/3196), [#2828](https://github.com/airbnb/lottie-web/issues/2828)
- (c) Proxy canvas:
  - Recorded methods (L190-208): `fillRect, setTransform, drawImage, beginPath, moveTo, save, restore, fillText, setLineDash, clearRect, clip, rect, stroke, fill, closePath, bezierCurveTo, lineTo`, plus property sets and gradients.
  - The main-thread replayer (L17762-17790) maps only `beginPath, closePath, rect, clip, clearRect, setTransform, moveTo, bezierCurveTo, lineTo, fill, save, restore`. Anything else is executed as `ctx[instruction.t] = instruction.a`.
- (a) OffscreenCanvas: a real `OffscreenCanvasRenderingContext2D` inside the worker. No per-frame message is emitted for canvas unless `canvas._isProxy` (L17493-17505).
- `useWebWorker` in `lottie.js`: the DataManager spins up a Blob worker for `loadAnimation`/`complete`/`loadData` message types. That is animation-data parsing and completion only.
  - The minified builds break it (`ReferenceError: a is not defined` / `_workerSelf`). This is open since 2022, with a community fork as the workaround.
  - The maintainer said in 2023 he was "thinking of deprecating this method in favor of using the lottie_worker.js". — [#2858](https://github.com/airbnb/lottie-web/issues/2858), [#3080](https://github.com/airbnb/lottie-web/issues/3080)
- The minified `lottie_worker.min.js` / bundler minification breaks with `ReferenceError: module is not defined`. Webpack folds the UMD `typeof module` check because the worker body is shipped via `fn.toString()`. The fix PR is open and unmerged. — [#2748](https://github.com/airbnb/lottie-web/issues/2748), [#3094](https://github.com/airbnb/lottie-web/pull/3094)

### Inferences
- In mode (c), methods outside the replay map (`stroke`, `fillText`, `drawImage`, `setLineDash`, `fillRect`, gradients) would overwrite the context method with an args array instead of calling it. Strokes and text would break and later calls would throw. The fallback is effectively broken for anything beyond filled paths. This is from reading the code, not tested.
- Mode (b) gives no main-thread rendering relief for a chat UI: every frame still costs a postMessage, a structured clone and DOM mutations on the main thread. Only mode (a) offloads rendering.
- Bundlers that re-minify `lottie_worker.js` (Vite/esbuild production builds) can hit #2748. Test the production Electron build, not just dev.

### Gaps
- No benchmark comparing modes (a), (b) and (c) was found.

## 4. Limits inside the worker (renderers, text/fonts, images, expressions, mattes/effects)

### Takeaway
Only the canvas renderer actually offloads work. Within it:
- Image layers are broken: the ProxyElement `<img>` is passed to `drawImage`.
- Web-font text fails quietly.
- Luminance mattes are skipped on purpose.
- Expressions do run, because `eval` works in workers.
- Shapes, masks, alpha mattes, gradients and transform effects work as in `lottie_canvas`.

### Cited Findings
- The worker bundle registers `canvas`, `html` and `svg` renderers and all shape modifiers (`tm, pb, rp, rd, zz, op`). It sets the expressions plugin (L17327-17341) and evaluates expressions with `eval('[function _expression_function(){' + val + ...` (L14718). `eval` is allowed in workers unless the worker CSP forbids `unsafe-eval` (inference).
- Images: `createImgData` does `createTag('img')`, which in the worker returns a ProxyElement. ProxyElement `addEventListener` just does `setTimeout(cb, 1)`, so the "load" fires immediately with no pixels (L83-85, L1487-1500). `CVImageElement` then calls `drawImage(proxy)` and Chrome throws `The provided value is not of type '(… ImageBitmap or OffscreenCanvas …)'` (open since 2023). — [#3036](https://github.com/airbnb/lottie-web/issues/3036)
- Fonts:
  - "Lottie Worker Quietly Failing with Fonts", Chrome 114, lottie_worker 5.12.2 (open). — [#2999](https://github.com/airbnb/lottie-web/issues/2999)
  - The font loader measures fallback widths via `document.body.appendChild(span)` + `node.offsetWidth` (L6420-6432). On a ProxyElement that is undefined.
  - Character measuring for canvas uses `new OffscreenCanvas(500,500).getContext('2d').measureText` (L6494).
  - `self.fonts` / FontFace exist in workers (Chrome 69, Firefox 105, Safari 15), but lottie never uses them. — [MDN WorkerGlobalScope.fonts](https://developer.mozilla.org/en-US/docs/Web/API/WorkerGlobalScope/fonts)
- Mattes: `if (this.data.tt >= 3 && !document._isProxy) assetLoader.loadLumaCanvas()`, with the code comment "the _isProxy check is to avoid drawing a fake canvas in workers that will throw an error" (L11410, L11482-11483).
  - Luma mattes (tt 3/4) need an SVG `feColorMatrix` filter in `document.body` plus `ctx.filter='url(#id)'`, which cannot work in a worker.
  - Alpha and alpha-inverted mattes in canvas were added in 5.10 via [#2917](https://github.com/airbnb/lottie-web/pull/2917) ("90 canvas matte masks"). The older request is [#2004](https://github.com/airbnb/lottie-web/issues/2004).
  - `OffscreenCanvasRenderingContext2D.filter` is Chrome 69, Firefox 116 and not in Safari (BCD), which matters for canvas effects in general. — [MDN filter](https://developer.mozilla.org/en-US/docs/Web/API/OffscreenCanvasRenderingContext2D/filter)
- Effects in canvas: only `CVTransformEffect` (id 35) is registered for the canvas renderer. The Tint, Fill, Stroke, Tritone, ProLevels, DropShadow, Matte3 and GaussianBlur effects are SVG-only registrations (L17346-17355).
- SVG renderer in worker on Safari < 16.4 only drew the first frame because worker rAF was missing. — [#2922](https://github.com/airbnb/lottie-web/issues/2922)
- `createImageBitmap` exists in workers in every target browser (Chrome 50, Firefox 42, Safari 15), but lottie-web's worker image path does not use it. — [MDN createImageBitmap](https://developer.mozilla.org/en-US/docs/Web/API/Window/createImageBitmap)

### Inferences
- Reaction-style vector Lotties with no images, no web fonts and no luma mattes are the safe subset. Embedded raster assets need a patch, such as replacing `createImgData` with `fetch` → `createImageBitmap` in the worker.
- Expressions in a worker isolate `eval` from the DOM. However, mode (b) SVG still re-materializes attributes on the main thread (#3196).

### Gaps
- No upstream test suite or compatibility list exists for the worker build. Text-layer behaviour with system fonts (`fOrigin 'n'`) in the worker was not verified.

## 5. Animations per worker / worker topology

### Takeaway
lottie_worker.js starts exactly one hard-coded worker per page and multiplexes every animation into it by id, each with its own transferred OffscreenCanvas. There is no option to pick or pool workers. Getting N workers means loading the module N times, for example via separate Blob URLs or iframes, or patching it.

### Cited Findings
- One `workerInstance` is created at module evaluation, and animations are keyed `'lottie_animationId_' + counter` on both sides (L17625-17633, L17966-17968). The worker keeps `animations[id] = {animation, events}` (L17526-17530).
- All animations inside the worker share lottie's single `animationManager` rAF loop, which calls `advanceTime` on each registered animation per tick (L2504-2514).
- `destroy()` before load completes is deferred via a `status: 'destroyable'` flag (L18011-18024, L18053-18056). The older bug where destroy did not clean up the OffscreenCanvas was closed in 2022. — [#2789](https://github.com/airbnb/lottie-web/issues/2789)
- Contrast: LottieFiles `DotLottieWorker` (ThorVG/WASM, not lottie-web) states "all `DotLottieWorker` instances share the same worker" by default, and adds a `workerId` option to group animations onto named workers. Its methods return Promises. It also needs `worker-src blob:` unless self-hosted via `setWorkerUrl()`/`setWasmUrl()`. — [LottieFiles docs: Render animations in a web worker](https://docs.lottiefiles.com/en/runtimes/distributions/js/v0.x/advanced/web-worker.md)

### Inferences
- A single lottie worker is one thread for all animations, so it saturates one core. Many concurrent reactions or stickers will drop frames together. Sharding needs code changes.
- The Blob-URL worker needs CSP `worker-src blob:` (or `child-src`) in Electron/web builds. The same requirement applies to dotLottie per its docs.

### Gaps
- No measurements were found on how many lottie-web canvas animations one worker can sustain at 60 fps. Use the local benchmark (lottie-lab) instead.

## 6. Real-world usage and wrappers

### Takeaway
None of the mainstream lottie-web wrappers use `lottie_worker.js`. ngx-lottie and the lottie-web bundles in some wrappers only expose the `useWebWorker` data-parsing flag. The maintained "Lottie in a worker" option in the ecosystem is LottieFiles' `@lottiefiles/dotlottie-web` `DotLottieWorker` (ThorVG renderer). Chromium/ChromeOS uses its own worker wrapper over an old lottie-web.

### Cited Findings
- Grep of the npm tarballs (1 Dec 2026) for `lottie_worker`, `lottie_canvas_worker`, `OffscreenCanvas`, `transferControlToOffscreen` and `useWebWorker`:
  - `lottie-react` 3.1.2 (2026-09-07): no matches
  - `react-lottie-player` 2.1.0 (2024-07-23): no matches
  - `vue3-lottie` 4.0.0: no matches
  - `ngx-lottie` 22.0.0: only `useWebWorker` in LOTTIE_OPTIONS, which calls `lottie.useWebWorker(flag)`
  - `@lottiefiles/react-lottie-player` 3.6.0: matches only inside its bundled lottie-web (`OffscreenCanvas` measureText helper, `useWebWorker`)
  - Sources: [lottie-react](https://www.npmjs.com/package/lottie-react), [ngx-lottie](https://www.npmjs.com/package/ngx-lottie), [react-lottie-player](https://www.npmjs.com/package/react-lottie-player), [@lottiefiles/react-lottie-player](https://www.npmjs.com/package/@lottiefiles/react-lottie-player)
- `npm search` for "lottie worker", "lottie offscreen" and "lottie offscreencanvas" returned no dedicated lottie-web worker wrapper package. Results were the general players listed above plus `@lottiefiles/dotlottie-web` 0.83.2 (2026-11-12). — [npm search](https://www.npmjs.com/search?q=lottie%20worker)
- Chromium vendors a worker wrapper: `third_party/lottie/lottie_worker.js` with README "Using the lottie player on a worker thread and an offscreen canvas". — [Chromium third_party/lottie](https://chromium.googlesource.com/chromium/src/third_party/+/master/lottie/)
- Community forks: RomanSkrypnik/lottie-web fixes the minified `useWebWorker`. — [#3080 comment](https://github.com/airbnb/lottie-web/issues/3080)
- Users asking how to load off the main thread got no maintainer reply (2025). — [#3170](https://github.com/airbnb/lottie-web/issues/3170)

### Inferences
- lottie-web's worker path is a lightly used, unofficial feature. Shipping it means owning a vendored patch for the minify bug (#2748/#3094), images (#3036), DOMLoaded ordering (#3163) and possibly worker sharding.

### Gaps
- No public production user of airbnb's `lottie_worker.js` (as opposed to Chromium's own wrapper) was found.
