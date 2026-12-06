# Reaction renderer benchmark: FPS, CPU, GPU, memory, interaction (design, 6 Dec 2026)

Branch `feat/react-renderers` from `origin/main` a8f2cdf1, worktree `.claude/worktrees/react-renderers`.

## Why

The reaction animations are drawn by `thorvg-worker` (ThorVG WASM in a Web Worker on a transferred OffscreenCanvas).
The 23 Nov lottie-lab run and the 1 Dec research (`research_notes/Lottie web worker renderer options/`) compared
renderers on a test page, by FPS only. The user wants every way of drawing a reaction measured **inside our app**, on
**FPS, CPU, GPU, memory and interaction**, so the trade-offs (main thread vs worker, SVG vs canvas vs cached frames,
Lottie engine vs baked sprite) are numbers from the real chat, not estimates.

## Goals

1. One renderer class per option behind the existing `ReactionRenderer` interface (`renderer.ts`), made by
   `ReactionRendererFactory` (one class + one `register` each). Components do not change, except for the interaction
   policy below.
1b. **Interaction stop policy, behind one flag** (user, 6 Dec: option b, "a flag to trigger this all"). Off by default.
   When on: a scroll stops the plays whose host leaves the screen; scrolling pauses the other running plays until the
   scroll ends; a tap on a playing reaction stops it. It lives in one shared place (a wrapper around the renderer,
   like `observed-renderer.ts`, plus one shared IntersectionObserver and scroll listener), so every renderer gets it
   with no per-renderer code. Flag: `REACTION_INTERACT_STOP=1` in `frontend/.env` (see Wiring). The reaction diagram and spec get
   the policy added once the benchmark has shown whether it helps (it stays off until then).
2. Each renderer measured on web and desktop on the same five measures, in the same scenarios.
3. One comparison report: renderer × measure × scenario, web and desktop, with how far to trust each number.

## Non-goals

- Choosing a new default. `thorvg-worker` stays the default; this work only produces the numbers.
- Making any renderer pass the perf gates. A main-thread renderer failing a threshold is data.
- Vendor packs (custom reacts) and their upload format.
- Safari/Firefox.

## Anti-goals

- Weakening or skipping an existing assertion or threshold so a renderer "passes".
- A number without its source: every value says which probe produced it; a probe that could not run reports
  "missing", never 0 (same rule as `gpu_util` in `main-perf.ts`).
- Benchmark code in the normal product build: probes load only behind the existing harness flags
  (`window.__REACTION_LOAD_E2E__`, `CHAT_OBSERVE=1`).

## Renderers (kinds)

Final list (user, 6 Dec: "benchmark the cores, not the wrappers"): each Lottie engine crossed with a drawing strategy.

| Core | Strategy | Kind | How it draws | Where |
|---|---|---|---|---|
| ThorVG (dotLottie) | main thread | `thorvg-main` | `@lottiefiles/dotlottie-web` `DotLottie` (already a dependency), one canvas per play; same-origin wasm via `setWasmUrl` like the worker | main thread |
| | worker, one canvas per play | `thorvg-worker` (exists, default) | ThorVG WASM in our worker on a transferred OffscreenCanvas | worker |
| | worker + shared frame cache + one canvas per row | `cached-blit-shared` | each (src, pixel size, frame) rasterized once by ThorVG in the worker and sent back as `ImageBitmap` into a shared frame cache; ONE shared main-thread rAF ticker `drawImage`s every live play into its row canvas (see "Shared canvases" below); one shared IntersectionObserver pauses off-screen rows. Cached bitmaps are never transferred (they would detach) | raster in worker, present on main |
| lottie-web | SVG on the page | `lottie-svg` | lottie-web light SVG renderer (`lottie_light`), one SVG tree per play | main thread |
| | canvas | `lottie-canvas` | lottie-web light canvas renderer (`lottie_light_canvas`), one canvas per play | main thread |
| tlottie (Rust/WASM) | its own worker pool | `tlottie` | npm `tlottie` (MIT wrapper around the dkaraush/tlottie engine, the one Telegram Web K moved to), its own pool of workers each with one WASM instance; pool size via `configureTLottie({workerCount})` | worker |
| no engine | sprite sheet + one shared frame loop | `js-sprite` | "traditional JS" (user, 6 Dec): each clip baked once into a WebP sprite sheet + manifest (frames, duration, columns); ONE shared rAF ticker moves `background-position` of each play's `<div>` to the current frame. Zalo stickers use the same shape (`stickerSpriteUrl`, `totalFrames`, `duration`) | main thread (style/paint) |
| no engine | CSS transform/opacity pop | `css` (exists) | hover only, **not benchmarked** | compositor |

**Shared canvases for `cached-blit-shared`** (user, 6 Dec: picker = the row, and big plays too):
- **Small plays: one canvas per picker bar.** Only `FramePicker` animates small loops today (bubble pills are stills),
  so the "row" is the hover picker: its 6–8 looping clips draw into one canvas over the bar instead of one canvas each.
- **Big plays: one canvas per group.** A long press plays `effect.json` under `activate.json` (112 CSS px) as one
  group, and a new group replaces the old one; a pill tap plays `center` + `around` (104 px) the same way. Each group
  draws into ONE canvas (effect frame first, then activate on top; around then center) instead of two stacked ones.
  With one group on screen at a time, that is in practice one canvas for all big plays.
- **Split cache, sized from the real plays** (user, 6 Dec: "32 MB so heavy?", then "this is to measure the cache"):
  the clips are 512 px, 60 fps; Thumbs Up has hover 120 frames, around 90, effect 180, activate 116. At dpr 2: a 32 px
  hover frame is ~16 KB (~2 MB a clip, the picker ≈ 16 MB); a 104 px tap `around` frame ~170 KB (~15 MB); a 112 px
  long-press frame ~200 KB (effect ~36 MB + activate ~23 MB ≈ 59 MB).
  - **Small LRU: 16 MB**, enough for the whole picker; big frames never go in it, so they cannot evict the picker.
  - **Big cache: only the group playing now** (long press or tap), at full size, because measuring the cost of
    caching is the point of this kind. Its frames are dropped ~3 s after the play ends: peak ~59 MB during a long
    press, ~0 at rest; a quick repeat of the same reaction still hits.
  - The memory column shows this cost next to `thorvg-worker` (which keeps no frames); the numbers decide whether
    caching is worth it.
- **First play vs repeat.** A first big play still rasterizes every frame and copies it to the main thread, so it can
  be slower than `thorvg-worker`; a repeat of the same reaction reads the cache. The report gives first-play and
  repeat-play numbers separately for this kind (and the cache hit rate), never one blended average.

Dropped from the earlier list (same engines behind another wrapper, or not a real candidate): `lottie-worker`,
`lottie-html`, `skottie-webgl` and the animated-SVG `css` (no `svg-anim` asset format).

All renderers keep the existing contract: own surface mounted in `host` and removed on end/stop/fail, `play()` never
throws and returns null when refused, `done` never rejects, same small/big caps and big-`group` replacement as
`thorvg-worker`, `frames`/`ms` in the result (`drawMs`/`maxFrameMs` where measurable).

Constraints found while reading the code:
- CSP is `script-src 'self' 'wasm-unsafe-eval'`, `worker-src 'self'`, `connect-src 'self'`: only the light lottie-web
  builds (no `eval`, no blob worker); all wasm and workers same-origin, Vite-hashed.
- Desktop Trusted Types: a second worker URL goes through the same `trustedWorkerUrl()` (`src/renderer/lib/trusted-worker.ts`);
  no policy change.
- `cached-blit-shared` needs a new worker request/reply pair returning `ImageBitmap`s; `WorkerReply` is zod-parsed, so a
  new `z.instanceof(ImageBitmap)` variant. The shared canvases break "one surface per play": the renderer finds the
  picker bar from `host` (a row marker on `FramePicker`) or uses the play's big `group`, mounts one canvas on the first
  play and removes it after the last play ends; `play()`/`done`/stop keep their per-play contract.
- `tlottie`: pin `tlottie@0.3.0` (0.4.0 is from 3 Dec, too new). Its wasm and worker files must load same-origin under
  `worker-src 'self'` and, on desktop, through `trustedWorkerUrl()`. If the wrapper only starts blob: workers or fetches
  wasm from a CDN and cannot be pointed at our files, the kind is reported as "blocked by CSP" with the reason, not
  patched around. tlottie 0.3.0 starts workers with `new Worker(new URL(...))`, which packaged desktop's Trusted Types
  refuses, so the renderer passes its own `pool` (a `TLottieWorkerPool` subclass whose `getWorker` starts the worker
  through `trustedWorkerUrl()`); no policy change. tlottie reports no drawn-frame count, so its play fps comes from the
  trace or is "missing". Feature coverage for our clips (mattes, effects) is checked once by eye against `thorvg-worker`.
- `js-sprite` needs a second asset format: `import-reaction-assets.mjs --format sprite` renders each clip's frames
  (headless Chromium, lottie-web canvas) at 2× the big size into one WebP sheet + manifest; sheet bytes and decoded
  bytes (w × h × 4) are results. `OKR_REACT_FORMAT` accepts `sprite`.
- `skottie-webgl`: `canvaskit-wasm` is added as a dependency used only by this kind, loaded by dynamic import so the
  default build does not ship it unless the kind is picked; the wasm goes through `locateFile` to the Vite-hashed URL.
- Reaction assets are gitignored; worktree runs copy `frontend/src/renderer/assets/reactions/` from the main checkout
  (or `pnpm assets:reactions`) and `rm -rf .vite out .run test-results` before e2e.

## Measuring (approach B, picked by the user)

Approaches considered:
- **A** Playwright + CDP only (trace, DevTools metrics, Event Timing): same numbers on web and desktop, but GPU only as
  time, not as load.
- **B (picked)** A, plus on desktop the per-process numbers only the Electron main process sees. These already exist
  behind `CHAT_OBSERVE=1`: `main-perf.ts` emits `perf.sample {cpu: {main, renderer, gpu, workers}, mem_mb}` each second
  from `app.getAppMetrics()` and, on macOS, `gpu_util` (Device Utilization % from `ioreg`) every 5 s; the page's
  `perf-sampler.ts` emits fps, slowest frame, long tasks and JS heap. B reuses these instead of adding new hooks.
- **C** a separate lab page (lottie-lab): dropped, it is not our app.

| Measure | Web (headless Chromium, Playwright + CDP) | Desktop (packaged Electron) |
|---|---|---|
| FPS | page rAF per 1 s window (min, p5, avg); per-play frames/s; **presented/dropped frames** from a Chrome trace | same + `perf.sample` fps |
| CPU | main-thread busy ms/s and worker busy ms/s from the trace (`RunTask` per thread); CDP `Performance.getMetrics` `TaskDuration`/`ScriptDuration` | + `perf.sample.cpu` % per process (main, renderer, gpu, workers) |
| GPU | GPU-process busy ms/s from the trace (viz/GPU thread tasks) | + `perf.sample.cpu.gpu` % and `gpu_util` % (macOS) |
| Memory | JS heap used (CDP), DOM node count, canvas count; peak and end-of-run | + `perf.sample.mem_mb` per process type (working set) |
| Interaction | during the load the test taps the reaction bar, types in the composer and scrolls the list; Event Timing entries (input delay, processing, presentation) give p50/p95/max and INP | same |

Scenarios (each renderer × each target). **Every scenario runs in the real chat app** (user, 6 Dec: "it should be
benchmark on real chat app"): the live stack, a signed-in viewer with a real group conversation open, built on the live
KR1 harness (`tests/e2e/reaction/live.ts`: real devices, `openBar`, long press and pill taps through the real UI), on the
web client and on the desktop app. The `__reactionLoad` seam (a blank layer outside the app) is not used by the bench;
`animation-load.spec.ts` keeps its own gate unchanged.
1. **Load**: in the open conversation, for 5 s: the picker open on a reacted message (its hover loops play), a long press
   (effect + activate, one big group) and pill taps (tap `center` + `around`), repeated on a fixed schedule, while the
   KR1 noise devices send messages into the conversation.
2. **Idle**: the same conversation open, the same noise, no reaction plays, for 5 s: the baseline each renderer's cost is
   measured against.
3. **KR1 live noise**: `live-animation-noise.spec.ts` with `OKR_RENDERER=<kind>`.

**Heavy noise and a slower CPU** (user, 6 Dec: the KR1 noise lands in the chat worker, so it hides what a main-thread
renderer costs). Two run conditions, recorded in each result and in the report header, never mixed:
- `BENCH_NOISE=heavy`: the viewer stays at the BOTTOM of the open chat (every one of the 54 msg/s is rendered and
  followed); the noise devices react 4 times a second to the newest message (chips redraw); two other conversations get
  8 msg/s each (the chat list reorders, badges change). Default `kr1` = the KR1 noise, viewer at the top.
- `BENCH_CPU_THROTTLE=4`: Chrome's slow-device emulation (CDP `Emulation.setCPUThrottlingRate`) on the page for the
  window, so the main thread's spare time shrinks as on a slower laptop. Whether Chrome also slows dedicated workers is
  read from the run (worker ms/s vs an unthrottled run), not assumed.
The worker sweep (0–16) and the main-vs-worker comparison run under heavy + ×4; the regression gate for the shipped
`thorvg-worker` (user picked the worker; fixed limits) takes its limits from those runs.

4. **Interaction vs animation** (user, 6 Dec: "lottie can be stopped when we interact, with rAF"): a main-thread,
   rAF-driven renderer stalls while the main thread handles input; a worker keeps drawing. During the interaction
   script, every play records its frame timeline, and the report gives, per renderer: longest animation freeze while
   input is handled (max gap between two drawn frames), frames lost during input, and the input's own delay. So both
   directions are measured: animation hurting input, and input freezing the animation.
5. **Abort by interaction** (user: "we can interact to abort the animation"): scenario 4's interaction script run
   twice per renderer, with the interaction stop policy (goal 1b) **off** and **on**. With it on, measured: time from
   the input event to the surface being gone (abort latency), how fast CPU/GPU fall afterwards (ms/s in the 1 s after
   vs the 1 s before), and whether the input delay and animation freezes of scenario 4 improve against the "off" run.

**Worker count sweep 0 → 16** (user, 6 Dec: "increase from 0 - 16 and choose the best number"): the worker kinds
(`thorvg-worker`, `cached-blit-shared` raster, `tlottie`) run at every pool size 0, 1, 2, … 16 (`poolSize`, already a
`ThorvgWorkerRenderer` option; `workerCount` for tlottie; set by `REACTION_WORKERS` in `frontend/.env`). 0 means the
same engine on the main thread (`thorvg-worker` → `thorvg-main`, `cached-blit-shared` → rasterize on the main thread);
tlottie has no main-thread mode in its wrapper, so its sweep is 1 → 16. This Mac has 8 cores (4 performance + 4 efficiency): sizes above 8 are run and marked "over core count".

**Picking the best count** (user's rule): per worker kind and target, rank the pool sizes by load-scenario play fps
min (higher is better), then main + worker CPU ms/s (lower), then memory peak (lower). The pick is the **smallest pool
size whose score is within 5% of the top size**, so idle workers are not paid for. Scores use the median of the 3
repeats; if the spreads of two sizes overlap, the smaller wins. The report shows the curve (fps, CPU, memory vs pool
size) and the pick for web and desktop separately; if they differ, both are given and the default change is left to
the user (non-goal: no new default in this work).

KR2–KR5 (spam, sync, 1:1, DAL) do not depend on the renderer: run once with the default, listed in the report as
such.

Repeats: 3 runs per renderer × scenario × target, the median reported plus the min–max spread. Runs never overlap
(shared containers, one Electron at a time).

## Wiring

- `RendererKind`/`KINDS` gain the new kinds; the hard-coded `KINDS` in `animation-load.spec.ts` gets them too.
- **Controls live in `frontend/.env`** (user, 6 Dec: "why URL? check it on env file"). Three keys, documented in
  `.env.example`, all optional:
  `REACTION_RENDERER=<kind>` (default `thorvg-worker`), `REACTION_WORKERS=<n>` (default 2),
  `REACTION_INTERACT_STOP=0|1` (default 0). They are read **at startup, not baked into the build**: the web server
  (`pnpm web` already loads `.env` via `--env-file-if-exists`) and the Electron main process read them and hand them to
  the page in its startup config; `ReactionRendererFactory.fromEnvironment` reads that config. So changing a value needs
  a restart, not a rebuild or repackage. Invalid values log once and fall back to the default. `?reactionRenderer=` and
  `VITE_REACTION_RENDERER` are removed (the load bench moves to the `.env` keys) so there is one way to set it.
- The benchmark scripts set the same keys in the environment of each run (the process env wins over the file), so a
  run never edits the developer's `.env`. `OKR_RENDERER` / `OKR_WORKERS` / `OKR_INTERACT_STOP` in
  `scripts/okr/common.sh` map to them (validated like `OKR_REACT_FORMAT`) and go into the run id and the KR report.
- `pnpm bench:renderers` runs, per kind (and per pool size for the worker sweep), the idle + load scenarios (web then desktop) and KR1, sequentially, continuing
  on failure, and writes `.run/bench/<run>/results.json` + `report.md`.

## Report

`report.md` (and a Notion page in v2 hub §5 next to the lottie-lab benchmark page, via the findings write-up): one
table per target, rows = renderer, columns = page fps min/p5, play fps min, dropped frames %, main CPU ms/s, worker CPU
ms/s, GPU ms/s (+ GPU %, desktop), heap/DOM/working set peak, interaction p95/INP, long tasks, sprite sheet bytes
(sheet and decoded), wasm bytes per engine; for `cached-blit-shared` also first-play vs repeat-play rows and
cache hit rate / evictions (small LRU and big cache).
Each column names its probe; missing values say why.

Then **the run list** (user, 6 Dec: "list our run"): one row per run, in the order run: run id, renderer, pool size,
target, scenario, repeat, start time, duration, status (ok / failed + reason / skipped + reason), and a link to its
raw files (`.run/bench/<run>/<run id>/`). Nothing is dropped from the list; a failed run stays visible and its cells
in the tables say "failed".

Then **the worker pick**: per worker kind × target, the 0–16 curve and the picked count with its score next to the
top score. Ends with "how far to trust it" (headless GPU differs from a real
window; worker frame counts vs presented frames; one machine).

## Calls made after the builder check (author's calls, not the user's)

- **Where it runs.** All scenarios, the worker sweep included, run in the real chat (live stack, KR1-style page: real
  reaction bar, composer, message list, real plays), per the user. The load seam is not used by the bench.
- **`css` kind.** Stays the hover-only transform/opacity pop it is today; it is in `KINDS` but not in the benchmark.
- **Renderer, pool size and policy on packaged desktop.** No rebuild per config: the main process reads the
  `REACTION_*` keys from the process env / `.env` at startup (see Wiring) and passes them to the page.
- **Desktop tracing.** CDP tracing against Electron through Playwright's `_electron` page (CDP session) is allowed;
  if a trace cannot be taken, those cells say "missing" and `perf.sample` still fills CPU %, GPU %, memory and fps.
- **Matrix size.** The 0–16 sweep only in scenario 1 (load); every other scenario uses pool size 2. That is
  (17 + 17 + 16) sizes × 2 targets × 3 repeats = 300 sweep runs, plus 7 kinds × (idle + load + interaction +
  abort-off + abort-on) × 2 targets × 3 = 210, plus 7 KR1 live runs × 3 = 21: about 531 runs, each 12 s of scenario plus
  ~20–30 s of real-chat setup; that is roughly 5–6 h sequential, so `bench:renderers` takes `--only sweep|kinds|kr1` and `--resume <run>` (skips
  run ids already `ok` in `results.json`) to split it over several sittings.

## Left to the builder

- Exact trace categories and the SQL/JS that turns a trace into busy ms/s per thread (see
  `research_notes/Chromium animation for React chat/benchmark_harness.md` Q3–Q4).
- How the web target is launched with GPU (headless vs `--headless=new` with GPU flags); state which in the report.
- Eviction details inside the 16 MB small LRU, the exact big-cache drop delay, ticker budget, row marker name and off-screen threshold for
  `cached-blit-shared`, within the shape above.
- Interaction script details (number of taps, typing speed), as long as it is the same for every renderer.
