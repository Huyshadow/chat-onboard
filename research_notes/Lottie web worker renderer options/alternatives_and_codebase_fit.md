# Lottie renderer alternatives to ThorVG-in-worker, and how a lottie-web worker renderer would fit (state as of 1 Dec 2026)

Repo paths below are relative to `chat-onboard/frontend/` unless they start with `research_notes/`. "RA/" = `src/renderer/features/chat/adapters/reaction-anim/`.

## Q1. Feature/compat matrix and maturity for each option; does DotLottieWorker already give what we want; is lottie-web still maintained?

### Takeaway
ThorVG (through dotlottie-web, which we already ship) is the most actively maintained option with the broadest web feature set, and it was the clear winner in our own benchmark. lottie-web is still the reference for feature coverage, but it is effectively frozen: no commits since Nov 2024, last release May 2025. rlottie is deprecated. `DotLottieWorker` can now be made CSP-compatible with `setWorkerUrl()` (added Sept 2026), which makes the comment in our worker partly out of date. It still calls `new Worker(<string>)` internally, though, so it probably conflicts with our desktop Trusted Types policy. This is unverified.

### Cited Findings

**Matrix (numbers checked against npm and GitHub on 1 Dec 2026)**

| Option | Expressions | Text | Mattes | Effects | Worker support | Size (raw, uncompressed) | License | Maintenance |
|---|---|---|---|---|---|---|---|---|
| lottie-web 5.13.0, canvas | Yes, but it uses `eval` (needs CSP `unsafe-eval`). The `light` builds drop expressions | Partial (glyph/font text) | Yes | Partial in canvas | Has its own `lottie_worker` / `lottie_canvas_worker` builds that start a **blob:** worker. Running its canvas renderer inside our own worker needs a `document` shim | `lottie_light_canvas.min.js` 203 KB; `lottie_canvas.min.js` 266 KB; `lottie_canvas_worker.min.js` 316 KB; no wasm | MIT | Last commit 2024-11-19; last npm release 5.13.0 on 2025-05-21; 863 open issues |
| @lottiefiles/dotlottie-web (ThorVG via dotlottie-rs). We pin 0.82.1; latest is 0.83.2 | Yes (ThorVG has supported expressions since 0.13.1; gaps remain) | Yes (ThorVG `sw` preset includes ttf) | Yes | ThorVG coverage | `DotLottie` on an OffscreenCanvas in our worker (current setup). `DotLottieWorker` has `workerId` sharing, `setWorkerUrl()` and `setWasmUrl()` | `dotlottie-player.wasm` 1.23 MB (canvas build); webgl 1.36 MB, webgpu 1.41 MB; README says ~500 KB compressed | MIT | Very active: commit 2026-12-01; 0.83.2 on 2026-11-12 |
| Raw ThorVG WASM (`@thorvg/lottie-player` / `@thorvg/webcanvas` 1.1.4) | `sw`/`gl`/`wg` presets: yes. `*-lite` presets: no | ttf in full presets; no fonts in lite | Yes | — | `thread` preset needs a cross-origin isolated page; no worker/OffscreenCanvas API documented in the README | `sw` wasm 610 KB, `sw-lite` 259 KB, `thread` 877 KB, default 902 KB | MIT | ThorVG v1.1.4 released 2026-11-19; commit 2026-12-01 |
| Skottie via CanvasKit (canvaskit-wasm 0.42.0) | The C++ `ExpressionManager` hook exists; no confirmed CanvasKit binding | Text slots and editors in CanvasKit tests; a font manager may not be exposed (2023 report) | Yes (bench drew our file) | — | CanvasKit can draw to a surface on an OffscreenCanvas; not verified here | `canvaskit.wasm` 7.3 MB (full build 8.2 MB) | BSD-3 | Skia is active (commit 2026-12-01); canvaskit-wasm 0.42.0 on 2026-08-18 |
| rlottie (Samsung) | No | Text block exists but glyphs and fonts are not supported | Alpha, luma and inverted | Fill, stroke and tint are not supported | Telegram ran it as wasm in workers | — | MIT-like (NOASSERTION on GitHub) | **Deprecated, "will be archived"**, no security support. Last release v0.2 (2020) |
| tlottie (Rust, dkaraush) — what Telegram uses now | Not documented | Not documented | Not documented | Not documented | Used in workers by tweb | `tlottie.wasm` 521 KB (SIMD), 506 KB (no SIMD) | MIT | Repo created 2026-07-14, 70 stars, pushed 2026-09-17 |
| Rive | Not Lottie (own `.riv` format and runtime, `@rive-app/canvas` 2.55.1). Not a drop-in option | | | | | | MIT | Active |

Sources:
- lottie-web: last commit 2024-11-19 "Merge pull request #3133", repo pushed 2025-09-01, 32.7k stars, 863 open issues — [GitHub airbnb/lottie-web](https://github.com/airbnb/lottie-web). npm latest 5.13.0 published 2025-05-21 — [npm lottie-web](https://www.npmjs.com/package/lottie-web). Build file sizes — [jsDelivr lottie-web@5.13.0](https://www.jsdelivr.com/package/npm/lottie-web).
- lottie-web expressions use `eval('[function _expression_function(){' + val + ...)` — `Onboarding_Project/lottie-web/player/js/utils/expressions/ExpressionManager.js:440` (local clone of [airbnb/lottie-web](https://github.com/airbnb/lottie-web)). `lottie_light_canvas.min.js` contains no `eval(`; `lottie_canvas_worker.js` contains one (grep of the local build).
- lottie-web's built-in worker starts from a Blob URL: `new Blob(['(' + fn.toString() + '())'])` → `URL.createObjectURL` → `new Worker(url)` — `lottie-web/player/js/worker_wrapper.js:544-546`. It fakes `document`/`window` for the renderer at `worker_wrapper.js:266-281` and hands the canvas 2D context to the renderer through `rendererSettings.context` at `:344-350`. The renderer itself calls `document.createElement` in `player/js/utils/helpers/html_elements.js:3`.
- LottieFiles points web users from lottie-web to ThorVG-based dotlottie-web — [WebSearch summary of LottieFiles docs/blog](https://lottiefiles.com/runtimes) (secondary; no formal deprecation of lottie-web found). Snyk shows ~2.6M weekly downloads — [Snyk lottie-web](https://security.snyk.io/package/npm/lottie-web).
- dotlottie-web: commit "fix(solid): reapply custom theme data on load (#1030)" on 2026-12-01; "feat(web): add setWorkerUrl() for CSP-compatible worker loading (#968)" on 2026-09-15; "fix(web): make setWasmUrl opt out of the CDN fallback (#962)" on 2026-08-27 — [GitHub LottieFiles/dotlottie-web](https://github.com/LottieFiles/dotlottie-web). npm 0.83.2 published 2026-11-12, MIT — [npm](https://www.npmjs.com/package/@lottiefiles/dotlottie-web).
- From the dotlottie-web README in our installed 0.82.1 (`node_modules/@lottiefiles/dotlottie-web/README.md:45,70-79`): "`DotLottieWorker` starts its worker from a `blob:` URL by default, which needs `worker-src blob:`. If your CSP forbids that, self-host … `dotlottie.worker.js` … `DotLottieWorker.setWorkerUrl(...)`, `DotLottieWorker.setWasmUrl(...)`. The worker URL must be same-origin." The WASM is "~500 KB compressed" — [dotlottie-web README](https://github.com/LottieFiles/dotlottie-web/tree/main/packages/web).
- The installed bundle creates the worker with `let e=…globalThis.__dotLottieWorkerUrl; if(e) return new Worker(e); let t=new Blob([…` (`dist/index.js`, minified). `setWorkerUrl` is in `dist/index.d.ts:2360` and `workerId?: string` is at `:2183`. CDN fallbacks `cdn.jsdelivr.net/npm/@lottiefiles/dotlottie-web@0.82.1/dist/dotlottie-player.wasm` and `unpkg.com/…` are hard-coded.
- ThorVG expressions: added in v0.13.1; v1.0 adds runtime overriding of expression variables; v1.1 speeds up expressions. Issue #2233 lists missing pieces (layer sub-object attributes, property methods, layer-space transforms, path point access) — [ThorVG releases](https://github.com/thorvg/thorvg/releases), [issue #2233](https://github.com/thorvg/thorvg/issues/2233), [ThorVG v1.1 post](https://www.thorvg.org/post/thorvg-v1-1-rising-the-standard). v1.1.4 released 2026-11-19 — [GitHub thorvg](https://github.com/thorvg/thorvg).
- ThorVG presets: "SW-Lite … basic Lottie specification (PNG only; Fonts and Expressions are not supported)". Sizes: sw ~600 KB, sw-lite ~250 KB, thread ~900 KB. "the page must be cross-origin isolated with the thread preset" — [@thorvg/lottie-player README](https://www.npmjs.com/package/@thorvg/lottie-player). File sizes — [jsDelivr @thorvg/lottie-player@1.1.4](https://www.jsdelivr.com/package/npm/@thorvg/lottie-player).
- rlottie: "This project is deprecated and will be archived … We does not provide security support". Its feature table marks Expressions ⛔, text Glyphs/Fonts ⛔, effects Fill/Stroke/Tint/Tritone ⛔, and all four matte types 👍 — [Samsung/rlottie README](https://github.com/Samsung/rlottie). Last release v0.2 in 2020; last commit 2026-09-30 (GitHub API).
- canvaskit-wasm 0.42.0 published 2026-08-18, BSD-3-Clause; `bin/canvaskit.wasm` 7,317,345 bytes, `bin/full/canvaskit.wasm` 8,242,911 — [npm canvaskit-wasm](https://www.npmjs.com/package/canvaskit-wasm), [jsDelivr](https://www.jsdelivr.com/package/npm/canvaskit-wasm). The Skottie `ExpressionManager` C++ class — [api.skia.org skottie](https://api.skia.org/namespaceskottie.html). Text slots in CanvasKit tests — [skottie_test.js m138](https://skia.googlesource.com/skia/+/chrome/m138/modules/canvaskit/tests/skottie_test.js). Font manager not exposed in CanvasKit (2023) — [skia-discuss](https://groups.google.com/g/skia-discuss/c/6DjWdiuaJ_o).
- @rive-app/canvas 2.55.1 published 2026-11-23, MIT — [npm](https://www.npmjs.com/package/@rive-app/canvas).
- Our own asset scan (Python walk of `src/renderer/assets/reactions/**/*.json`, 30 files): 0 expression strings, 0 text layers (`ty:5`), 0 layer effects, 2 track mattes. The built-in reaction set needs no expressions, text or effects. User-uploaded custom reacts (Lottie JSON, PR #232) can contain anything.

### Inferences
- **DotLottieWorker vs our setup.** Our worker (`RA/reaction-lottie.worker.ts:9`) says we avoid `DotLottieWorker` because "that one builds a blob: worker and fetches wasm from a CDN". Since 0.82.x both problems can be avoided with `setWorkerUrl()` and `setWasmUrl()`. One risk remains on desktop: the packaged CSP enforces Trusted Types (`src/main/adapters/security/csp.ts:38-40`), and the library calls `new Worker(e)` with whatever URL it stored. Passing the `TrustedScriptURL` from our `trustedWorkerUrl()` through `setWorkerUrl` might work, but this is untested. A plain string would be refused.
- `DotLottieWorker` would also hand frame timing back to the library (its own rAF/autoplay loop). We would lose our fixed-60-fps, time-based tick and the exact `frames/ms` accounting the perf e2e reads. So it would not give us more than we already have. Its main gain would be `workerId`-based sharing, which our 2-worker pool already provides.
- lottie-web is usable but unmaintained. For our files the light canvas build (no `eval`, 203 KB) would cover everything we need. For arbitrary custom reacts it would silently drop expressions. The full build would need `unsafe-eval`, which our CSP forbids (`csp.ts:9`).
- rlottie should not be adopted (deprecated, no security support). Telegram itself has moved off it (Q2). Skottie is roughly 6× bigger than ThorVG and was slower in our bench at ×40.

### Gaps
- No per-feature Lottie spec coverage matrix was found for ThorVG, Skottie or tlottie. Expressions/text/effects coverage for those comes from release notes and issues, not a test suite.
- dotlottie-web's worker mode with a TrustedScriptURL under `require-trusted-types-for 'script'` has not been tried.
- Brotli/gzip transfer sizes were not measured. Sizes above are raw files.

## Q2. Telegram (Web K tweb, Desktop): what renderer, how and why, what is in their worker code?

### Takeaway
Both Telegram clients have moved from rlottie to **tlottie**, a Rust Lottie renderer. tweb replaced rlottie on 2026-07-21. Our 19 Nov notes found tlottie in Telegram Desktop 7.4.4. tweb runs tlottie WASM in a pool of workers that draw on OffscreenCanvas. Each worker runs its own `setTimeout` clock per animation ("free-run"), keeps a frame cache of ImageBitmaps shared by name, and pauses on hidden tabs.

### Cited Findings
- tweb commit "Replace rlottie with tlottie" on 2026-07-21. The previous rlottie commit (2026-07-15) was "Fix blank stickers in Safari by not SharedWorker-pooling rlottie decode". Later commits: "Lottie: animations off screen stop holding memory, and the workers give it back after a burst" (2026-10-19) — [tweb commits for src/lib/lottie/tlottie.worker.ts](https://github.com/morethanwords/tweb/commits/master/src/lib/lottie/tlottie.worker.ts). tweb is GPL-3.0, pushed 2026-11-24 — [GitHub morethanwords/tweb](https://github.com/morethanwords/tweb).
- tweb vendors two wasm builds pinned by commit and sha256 (`SOURCE_COMMIT = '758c7cb…'`): `tlottie.wasm` (simd128) and `tlottie.nosimd.wasm`, "so browsers without WebAssembly SIMD still get a renderer". Sizes are 521,277 and 505,964 bytes; the worker bundle is 30 KB — [scripts/vendor-tlottie.mjs](https://github.com/morethanwords/tweb/blob/master/scripts/vendor-tlottie.mjs), [src/lib/lottie/lottieLoader.ts:19-26](https://github.com/morethanwords/tweb/blob/master/src/lib/lottie/lottieLoader.ts).
- Worker start: `new Worker(new URL('./tlottie.worker.ts', import.meta.url))` through `apiManagerProxy.registerThreadedWorker`. A `visibilitychange` listener is commented: "SharedWorker timers are NOT tab-throttled — fully pause free-run clocks while [hidden]" — [lottieLoader.ts:180-196](https://github.com/morethanwords/tweb/blob/master/src/lib/lottie/lottieLoader.ts).
- Worker internals ([tlottie.worker.ts](https://github.com/morethanwords/tweb/blob/master/src/lib/lottie/tlottie.worker.ts)):
  - `TLottieItem` owns `canvases: OffscreenCanvas[]` (several canvases can show one animation).
  - fps is clamped to `Math.max(1, Math.min(60, animation.frameRate))`.
  - Frames are drawn by a "free-run" `setTimeout` loop with deadline correction (`frThen = max(now, frThen + frInterval)`), with `suspendFreeRun`/`resumeFreeRun`/`stopFreeRun` (lines ~330-420).
  - A per-name frame cache (`framesCacheByName: Map<name, {frames: Map<frame, ImageBitmap>, refs}>`) is shared across items and tabs. "a cached bitmap must NEVER be transferred … ship a copy".
  - Frames can also be posted back as transferred `ImageBitmap`s (`port.postMessage({reqId, frame}, [frame])`).
- tweb only renders offscreen when OffscreenCanvas and ImageBitmap are available and the browser is not Safari, which "keep[s] sticker rendering on the main-thread paint" — [shouldRenderOffscreen.ts](https://github.com/morethanwords/tweb/blob/master/src/lib/lottie/shouldRenderOffscreen.ts).
- tlottie: "Library for drawing lottie animations, written in Rust … benchmarked across 17k+ animations from Telegram, against rlottie and thorvg … SIMD on … WASM … Safe. Lottie JSON is treated as untrusted input". Frame time vs rlottie2019 on macOS arm is −61.5% at 64 px. Repo created 2026-07-14 — [dkaraush/tlottie](https://github.com/dkaraush/tlottie).
- Telegram Desktop 7.4.4 links `tlottie` (exact-case `rlottie` has 0 hits). `Lottie::FrameGenerator` halves 60 fps files to 30 fps for reactions, keeps 2 frames and renders the next on a background queue — `research_notes/2026-11-19-telegram-reaction-animation.md:68-74` (our own binary RE).

### Inferences
- "Why" (inferred from the commit messages and the tlottie README): speed (−50–70% frame time vs rlottie), safety with untrusted JSON, and rlottie being abandoned. Telegram does not support expressions in stickers anyway.
- The tweb design differs from ours in four ways: a frame cache shared across copies of the same animation, pause on hidden tab or off screen, several canvases per animation item, and a SIMD/non-SIMD wasm pick. Each could be added to our ThorVG worker without changing the engine.

### Gaps
- tlottie's Lottie feature coverage (expressions/text/effects) is not documented in its README.
- Telegram Web A (Web Z) was not inspected. The local `Onboarding_Project/Telegram-web-z` clone exists but was not searched.

## Q3. In our repo: renderer interface, factory, ThorVG worker wiring, Electron vs web gating, lottie-web dependency, benchmark tooling

### Takeaway
Components only see `ReactionRenderer.play()`. A factory keyed by `RendererKind` picks the implementation. The default `thorvg-worker` mounts a fresh canvas per play, transfers it to one of 2 lazily started module workers, and a worker-side player (engine-agnostic except for its `create()` dependency) drives ThorVG frame by frame. There is **no lottie-web dependency** in the app, only `@lottiefiles/dotlottie-web` 0.82.1. lottie-web exists only in the external lottie-lab bench and a local clone.

### Cited Findings
- **Interface** `RA/renderer.ts:5-42`:
  - `RendererKind = 'thorvg-worker' | 'css' | 'static'` (`:5`).
  - `PlayRequest {host, reactKey, file, src, width, height (CSS px), loop, size: 'small'|'big', group?}` (`:11-23`).
  - `PlayHandle {stop(), done: Promise<PlayResult>}`; `done` never rejects (`:24-26`).
  - `ReactionRenderer {kind, play(): PlayHandle|null, stats(), dispose()}` (`:30-36`).
  - `RendererOptions {reducedMotion, dpr, log}` (`:38-42`).
  - The renderer owns its drawing surface and mounts it inside `host` (`:9-10`).
- **Factory** `RA/renderer-factory.ts`:
  - `KINDS` list (`:4`).
  - `StaticRenderer` fallback (`:13-22`).
  - `ReactionRendererFactory.register/create` with fallback to static plus a one-time log (`:28-46`).
  - `fromEnvironment()`: `?reactionRenderer=` URL param, then `VITE_REACTION_RENDERER`, then the default (`:49-55`).
  - Registrations (`:64-65`). The `css` kind is declared but **not registered**.
- **Page wiring** `src/renderer/features/chat/presentation/reactions/renderer-context.tsx:5-15`: one renderer per page, created on first use, overridable by React context. The consumer is `presentation/components/ReactionLottie.tsx:72-132`, used by `FramePicker.tsx:151,162,481`.
- **ThorVG worker renderer** `RA/thorvg-worker-renderer.ts`:
  - Worker URL via `?worker&url` + `trustedWorkerUrl`, `{type:'module'}` (`:5-9`).
  - `SMALL_CAP = 40` (`:46`). Pool `poolSize ?? 2`, lazy (`:91`). Round-robin `pickWorker` (`:185-225`).
  - Canvas created, sized `width×dpr`, appended to host, `transferControlToOffscreen()`, posted with transfer list (`:110-125`).
  - `src` is resolved against the page URL because the worker resolves against `/assets/` (`:122-123`).
  - Big-group replacement (`:100-105`). Stop handshake with 1 s timeout (`:48,170-183`). Dead worker → fail its plays and recreate the slot later (`:212-220`).
  - `makeWorker` is injectable (`:86-87`); the component test uses a FakeWorker (`tests/component/thorvg-worker-renderer.test.tsx:34-41`).
- **Protocol** `RA/protocol.ts:7-18`. Page→worker: `play {id, canvas: OffscreenCanvas, src, width, height, dpr, loop}`, `stop {id}`, `still {id, data}`. Worker→page (zod-parsed): `ended {id, frames, ms}`, `failed {id, reason}`, `still {id, png: Blob}`.
- **Worker** `RA/reaction-lottie.worker.ts`:
  - Imports `DotLottie` (plain, not `DotLottieWorker`) and the wasm via `?url&no-inline` (`:1-4,9`). `DotLottie.setWasmUrl(wasmUrl)` (`:11`).
  - Wires `createLottiePlayer` with the real `DotLottie`/fetch/postMessage/performance.now (`:13-18`).
  - Still PNG renderer for custom react upload: 256² OffscreenCanvas, frame 0, `convertToBlob` (`:20-60`); used by `renderLottieStill` in `thorvg-worker-renderer.ts:11-44`.
- **Engine-agnostic player** `RA/lottie-player.ts`:
  - `LottieAnimation` slice interface: `isLoaded`, `totalFrames`, `duration`, `setFrame`, `addEventListener('load'|'loadError'|'renderError')`, `destroy` (`:7-17`).
  - `LottiePlayerDeps {create, fetch, post, now}` (`:27-32`).
  - JSON fetched once per src per worker (`:51-66`). `setTimeout` tick at 60 fps (`:34-36,91-112`). Play/stop handling (`:114-157`).
- **Electron vs web**:
  - Desktop CSP: `script-src 'self' 'wasm-unsafe-eval'` (`src/main/adapters/security/csp.ts:7-9`), `worker-src 'self'` (`:29`), Trusted Types on non-dev builds (`:38-40`).
  - Trusted Types policy factory: `src/renderer/lib/trusted-worker.ts:16-37`.
  - The `app://` protocol serves `.wasm` as `application/wasm` and `.json` (`src/main/adapters/security/app-protocol.ts:18,24,63-84`).
  - The web build server sends the same CSP minus Trusted Types, plus `Cache-Control: no-store` (`scripts/web/server.ts:103-104`).
  - The perf e2e gates only the desktop build; the web build is record-only (`tests/e2e/reaction/animation-load.spec.ts:60-62,97-104,112,149-155`). Kinds benchmarked: `['thorvg-worker','css']` (`:16`).
  - In-app bench seam: `presentation/reactions/load-bench.ts:1-60` (40 small loops + 1 big, `window.__reactionLoad`).
- **Dependency**: `package.json:45` `"@lottiefiles/dotlottie-web": "0.82.1"` (exact pin). No `lottie-web` in `package.json`/`pnpm-lock.yaml`.
- **Benchmark tooling (lottie-lab)** `research_notes/2026-11-23-lottie-renderer-benchmark.md`:
  - Code is in `Onboarding_Project/telegram-reactions-dl/lottie-lab/` (`serve.py`, `index.html`, `lab.js`; renderers at `lab.js:388`, `runOne` at `lab.js:521`).
  - 8 renderers including lottie-web SVG/HTML/Canvas2D, ThorVG Canvas2D/Worker/WebGL, and Skottie.
  - Chrome 157, 64 px Red Heart. At ×40: lottie-web Canvas2D 12 fps (JS 75.5 ms avg), ThorVG→Canvas2D 14.7 fps (62.3 ms), ThorVG Worker 60 fps with 4 workers, Skottie 18.6 fps (`:37-80`).
  - Caveats: worker counted player frame events, not presented frames; one sample (`:90-94`).
  - lottie-lab had no **lottie-web-in-worker** variant.

### Inferences
- Electron and web use the same renderer code. The only differences are Trusted Types (desktop prod) and the perf gate. No user-agent or Electron check selects a renderer.

### Gaps
- `research_notes/Chat reaction animation rendering paths/` is empty, and no other `*lottie*` renderer note exists besides the 23 Nov benchmark and the Telegram notes.

## Q4. How we update the worker: frame driving, canvas add/remove, worker + WASM loading, versioning, rebuild (and what a lottie-web worker reuses)

### Takeaway
The worker drives every frame itself with a per-play `setTimeout` chain at 60 fps, computing the frame from elapsed time. The main thread sends only `play` and `stop`: no pause/seek/resize/visibility messages and no batching. Canvases are created per play and removed on end, stop or unmount; nothing reacts to scroll-out or a hidden tab. The worker and wasm are Vite-hashed same-origin assets, loaded through Trusted Types on desktop, with wasm compiled under `wasm-unsafe-eval`.

### Cited Findings
**(1) Frame driving**
- Who ticks: the worker. `tick()` reads `deps.now()`, computes `frame = (t - cycleAt)/1000 * rate` (rate = `totalFrames/duration`), calls `anim.setFrame(frame)`, counts `frames++`, and schedules the next tick at `firstAt + frames*FRAME_MS` via `setTimeout` (`RA/lottie-player.ts:91-112`; `FPS = 60`, `FRAME_MS = 1000/60` at `:34-36`). The comment reads "draw every frame (the product floor is 50 fps, so halving is not an option)".
- dotlottie's own loop is disabled: `autoplay:false, loop:false`, `autoResize:false, freezeOnOffscreen:false` (`:124-130`). Looping is handled by resetting `cycleAt` at the end (`:103-107`). There is no rAF in the worker and none on the main thread for animation.
- The only main-thread rAF is positional: tap overlays follow the icon with `transform` every frame (`ReactionLottie.tsx:137-159`). It never messages the worker.
- Messages: `play`, `stop`, `still` only (`RA/protocol.ts:7-11`). Size is fixed at play time (`thorvg-worker-renderer.ts:110-117` → `lottie-player.ts:120-121`); there is no resize message. No pause, seek or visibility messages.
- Batching: none. One `postMessage` per play (`thorvg-worker-renderer.ts:124-125`). Each play has its own `DotLottie` instance and its own timer (`lottie-player.ts:114-144`). Plays share a worker only through round-robin (`:185-225`).
- Load control: `SMALL_CAP = 40` small plays, one big group at a time, `prefers-reduced-motion` → no play (`thorvg-worker-renderer.ts:95-105`). A long-press "effect + activate" pair shares a `group` (`ReactionLottie.tsx:103`).
- No frame cache: each play re-renders. The JSON text is cached per worker (`lottie-player.ts:51-66`).

**(2) Canvas add/remove, unmount, scroll-out**
- Add: `play()` creates a new `<canvas>` in `host` and transfers it. A transfer failure removes the canvas and returns null so the static icon stays (`thorvg-worker-renderer.ts:113-130`).
- Remove:
  - `release()` removes the canvas and frees the cap slot (`:136-139`).
  - On `ended`/`failed` the play is settled (`:164-168,207-210`).
  - On `stop()` the slot is freed immediately, `{type:'stop'}` is posted, and `done` waits ≤ 1 s for the worker's `ended` with real frames/ms (`:170-183`).
  - The worker always answers a stop, even for an unknown id (`lottie-player.ts:150-155`), then `destroy()`s the DotLottie (`:68-76`).
- Unmount or clip change: the `useEffect` cleanup in `ReactionLottie.tsx:127-131` calls `stopAll()`. Results from component-initiated stops are not reported (`:122-123`).
- Scroll-out and hidden tab: no handling. Renderer code has no IntersectionObserver and no `visibilitychange`. Those exist only in pill-seen and attention hooks (`hooks/use-pill-seen.ts:18-22`, `hooks/useReactAttention.ts:15`). A looping play keeps ticking off screen until its component unmounts. Our reactions are short and mostly non-looping, so plays end on their own.
- Worker death: `onerror`/`onmessageerror` terminate the worker, fail its plays, and null the slot so the next play starts a fresh worker (`thorvg-worker-renderer.ts:212-220`). `dispose()` terminates the whole pool (`:150-156`).

**(3) Loading, versioning, rebuild**
- Worker script: `import animationWorkerUrl from './reaction-lottie.worker.ts?worker&url'` makes Vite emit a separate hashed chunk; `new Worker(trustedWorkerUrl(url), {type:'module'})` (`thorvg-worker-renderer.ts:5-9`). The TT policy accepts only URLs registered through the factory (`src/renderer/lib/trusted-worker.ts:11-37`). With no `trustedTypes` (dev, tests) a plain string is used.
- Workers start lazily on first play (`thorvg-worker-renderer.ts:185-191`). The page renderer is created on first use (`renderer-context.tsx:7-8`).
- WASM: `@lottiefiles/dotlottie-web/dotlottie-player.wasm?url&no-inline` + `DotLottie.setWasmUrl()` inside the worker, so it is a same-origin file and never inlined or loaded from the CDN (`reaction-lottie.worker.ts:2-4,11`). It is compiled under `'wasm-unsafe-eval'` (`csp.ts:7-9`).
- Electron: the renderer loads from `app://deskflow/`. `registerAppProtocol` resolves the file under the build root, adds CSP and nosniff, and sets the MIME (`.wasm` → `application/wasm`) (`app-protocol.ts:24,63-84`; test `tests/unit/app-protocol-mime.test.ts:15`). The web build is served by `scripts/web/server.ts` with `Cache-Control: no-store` on every response (`:103`).
- Versioning: Vite content hashes the file names, e.g. `.run/web-chat/client/assets/reaction-lottie.worker-uGg6fQCl.js` and `dotlottie-player-Cev9X3XJ.wasm` (current local build output). A rebuild changes both names, so no stale-cache problem exists. The engine version is the exact pin `0.82.1` (`package.json:45`).
- Rebuild: the normal Vite renderer build covers it. The worker is not a Forge entry; Forge's worker entries are only chat/db workers in `forge.config.ts:29-31`. Memory note: clean `.vite out .run` before e2e.
- Reaction JSON files are found by `import.meta.glob(... '?url&no-inline')` (`presentation/reactions/reaction-assets.ts:17`). They are hashed assets fetched by the worker.

### Inferences
**What a lottie-web worker reuses vs what differs**
- Reusable as-is:
  - `renderer.ts` interface; `protocol.ts` (`play`/`stop` fit unchanged).
  - The whole page side of `ThorvgWorkerRenderer`: pool, caps, groups, canvas transfer, stop handshake, failure handling. It only hard-codes the worker URL (`:7-9`) and already accepts `makeWorker`.
  - `createLottiePlayer` timing loop and fetch cache, through a new `create()` adapter.
  - Trusted Types and CSP plumbing, the `app://` protocol, `load-bench.ts`, and the e2e `KINDS` list.
- Differs:
  - New worker entry that imports `lottie-web/build/player/lottie_light_canvas` (no `eval`, so the CSP stays as is).
  - A `document`/`window` shim before import, as lottie-web's own `worker_wrapper.js:266-281` does.
  - `rendererSettings.context = canvas.getContext('2d')` (like `worker_wrapper.js:344-350`).
  - `animationData: JSON.parse(text)`; no wasm or `setWasmUrl`.
  - Event names differ: `DOMLoaded`, `data_failed`, `error`.
  - The `still` path either stays on ThorVG or is ported.
- Do **not** use lottie-web's packaged `lottie_worker`/`lottie_canvas_worker`: they start a blob: worker (`worker_wrapper.js:544-546`), blocked by `worker-src 'self'` and TT.
- Performance expectation, inferred from the lottie-lab numbers (main thread, 64 px): lottie-web Canvas2D costs about 1.9 ms per copy at ×40 (75.5 ms / 40). Spread over our default 2 workers, that is ~38 ms per worker per 16.7 ms frame. With 40 small plays it would likely miss the 50 fps floor unless the pool grows (~5+ workers) or sizes are smaller than 64 px. This must be measured, not assumed.

### Gaps
- Chromium's throttling of `setTimeout` in a dedicated worker while the page is hidden was not verified. Our worker has no explicit pause.
- No measured lottie-web-in-worker numbers exist in our repo or in lottie-lab.

## Q5. Concretely: files and classes for a `LottieWebWorkerRenderer`, and what can be reused

### Takeaway
About 3 new small files plus 3 one-line edits. Generalise `ThorvgWorkerRenderer` into a worker-URL-parameterised class (or subclass it), add a lottie-web worker entry that reuses `createLottiePlayer` through an adapter, and register a new kind.

### Cited Findings
- Extension point stated in code: "A new renderer is one class plus one `register(kind, …)` call" (`RA/renderer-factory.ts:24-26`).
- Kind list and union to extend: `RA/renderer.ts:5`, `RA/renderer-factory.ts:4`. Registration site: `:64-65`.
- Engine seam: `LottieAnimation` and `LottiePlayerDeps.create` (`RA/lottie-player.ts:7-32`).
- Hard-coded worker URL: `RA/thorvg-worker-renderer.ts:7-9`. Injectable `makeWorker`: `:86-87`.
- E2E kinds: `tests/e2e/reaction/animation-load.spec.ts:16`. Existing worker test pattern: `tests/web/reaction-lottie-worker.test.ts`, `tests/component/thorvg-worker-renderer.test.tsx`.

### Inferences
Proposed shape (not built; read-only task):
1. `RA/renderer.ts:5`: add `'lottie-web-worker'` to `RendererKind`. Add it to `KINDS` (`renderer-factory.ts:4`) and to the e2e `KINDS`.
2. `RA/worker-lottie-renderer.ts` (refactor): move `ThorvgWorkerRenderer`'s body into `WorkerLottieRenderer(kind, makeWorker, opts)`. Keep `ThorvgWorkerRenderer` as a thin subclass so its tests stay. Alternatively, `LottieWebWorkerRenderer extends ThorvgWorkerRenderer` passing `makeWorker`, but `kind` is a readonly literal, so the base needs a kind parameter.
3. `RA/lottie-web-worker-renderer.ts`: `import url from './reaction-lottie-web.worker.ts?worker&url'`, `makeWorker = () => new Worker(trustedWorkerUrl(url), {type:'module'})`, `kind = 'lottie-web-worker'`.
4. `RA/reaction-lottie-web.worker.ts`: shim `document`/`window` and import `lottie-web/build/player/lottie_light_canvas`. Build `createLottiePlayer({create: (cfg) => adaptLottieWeb(cfg), fetch, post, now})`. `still` either replies `failed` (keep ThorVG for stills) or is ported.
5. `RA/lottie-web-adapter.ts`: implements `LottieAnimation` over `lottie.loadAnimation({renderer:'canvas', autoplay:false, loop:false, animationData: JSON.parse(cfg.data), rendererSettings:{context: cfg.canvas.getContext('2d'), clearCanvas:true}})`. Mapping:
   - `setFrame(f)` → `goToAndStop(f, true)`
   - `totalFrames` → `anim.totalFrames`
   - `duration` → `anim.getDuration(false)`
   - `isLoaded` → `anim.isLoaded`
   - `load` ← `DOMLoaded`; `loadError` ← `data_failed`; `renderError` ← `error`
   - `destroy()`.

   The `data` string is already JSON text from `load()`.
6. `renderer-factory.ts`: `register('lottie-web-worker', (o) => new LottieWebWorkerRenderer(o))`. Select it with `?reactionRenderer=lottie-web-worker` or `VITE_REACTION_RENDERER`.
7. `package.json`: add `lottie-web` 5.13.0 (exact pin, matching house style). No CSP change is needed if only the light (no-expression) build is imported.

Reused unchanged: protocol, pool/caps/stop handshake, Trusted Types URL factory, app protocol/MIME, page context, load-bench, e2e harness.

### Gaps
- Whether lottie-web 5.13.0's light canvas renderer works fully in a worker with only a minimal shim (no `document.fonts`, images, etc.) is untested. lottie-web's own wrapper shows a working shim exists, but it targets its bundled build.
