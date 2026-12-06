# Reaction renderer benchmark: FPS, CPU, GPU, memory, interaction (design, 6 Dec 2026)

Branch `feat/react-renderers` from `origin/main` a8f2cdf1, worktree `.claude/worktrees/react-renderers`.

## Why

The reaction animations are drawn by `thorvg-worker` (ThorVG WASM in a Web Worker on a transferred OffscreenCanvas).
The 23 Nov lottie-lab run and the 1 Dec research (`research_notes/Lottie web worker renderer options/`) compared
renderers on a test page, by FPS only. The user wants every way of drawing a reaction measured **inside our app**, on
**FPS, CPU, GPU, memory and interaction**, so the trade-offs (main thread vs worker, SVG vs canvas vs cached frames,
Lottie vs animated SVG) are numbers from the real chat, not estimates.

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

| Kind | How it draws | Where |
|---|---|---|
| `thorvg-worker` (exists, default) | ThorVG WASM in our worker on a transferred OffscreenCanvas | worker |
| `lottie-svg` | lottie-web light SVG renderer (`lottie_light`), one SVG tree per play | main thread |
| `lottie-canvas` | lottie-web light canvas renderer (`lottie_light_canvas`), one canvas per play | main thread |
| `thorvg-main` | `@lottiefiles/dotlottie-web` `DotLottie` (already a dependency), one canvas per play; same-origin wasm via `setWasmUrl` like the worker | main thread |
| `cached-blit` | each (src, pixel size, frame) rasterized once by ThorVG in the worker and sent back as `ImageBitmap`; a bounded LRU cache (64 MB); ONE shared main-thread rAF ticker `drawImage`s every play; one shared IntersectionObserver pauses off-screen plays. Cached bitmaps are never transferred (they would detach) | raster in worker, present on main |
| `lottie-worker` | lottie-web light canvas inside our worker on a transferred OffscreenCanvas; `ThorvgWorkerRenderer` parameterised on `kind` + `makeWorker` (or subclassed); `createLottiePlayer` through an adapter | worker |
| `lottie-html` | lottie-web light HTML renderer (`lottie_light_html`), one DOM tree per play (user, 6 Dec: lab row 2) | main thread |
| `skottie-webgl` | CanvasKit/Skottie (`canvaskit-wasm`, 7.3 MB WASM, same-origin), one WebGL canvas per play (user, 6 Dec: lab row 5). Chrome caps live WebGL contexts at about 16 per page; plays past the cap lose the oldest context, which is counted and reported, not hidden | main thread (GPU) |
| `js-sprite` | "traditional JS" (user, 6 Dec): each clip baked once into a WebP sprite sheet + manifest (frames, duration, columns); ONE shared rAF ticker moves `background-position` of each play's `<div>` to the current frame. Zalo stickers use the same shape (`stickerSpriteUrl`, `totalFrames`, `duration`) | main thread (style/paint) |
| `css` (animated SVG) | a self-contained animated `<clip>.svg` (CSS `@keyframes`, no script) in an `<img>`; restarted by resetting `src`; ends after the clip duration from a manifest | Blink (main thread style/paint) |

All renderers keep the existing contract: own surface mounted in `host` and removed on end/stop/fail, `play()` never
throws and returns null when refused, `done` never rejects, same small/big caps and big-`group` replacement as
`thorvg-worker`, `frames`/`ms` in the result (`drawMs`/`maxFrameMs` where measurable).

Constraints found while reading the code:
- CSP is `script-src 'self' 'wasm-unsafe-eval'`, `worker-src 'self'`, `connect-src 'self'`: only the light lottie-web
  builds (no `eval`, no blob worker); all wasm and workers same-origin, Vite-hashed.
- Desktop Trusted Types: a second worker URL goes through the same `trustedWorkerUrl()` (`src/renderer/lib/trusted-worker.ts`);
  no policy change.
- `cached-blit` needs a new worker request/reply pair returning `ImageBitmap`s; `WorkerReply` is zod-parsed, so a new
  `z.instanceof(ImageBitmap)` variant.
- `lottie-worker`: lottie-web reads `window`/`document` at load, so the worker needs a minimal shim; images, web fonts and
  luma mattes are broken in workers. If it needs more than a small shim, it is dropped and the report says why.
- `css` needs an asset format: `import-reaction-assets.mjs --format svg-anim` bakes each Lottie clip (hover, center,
  around, effect, activate) by sampling lottie-web's SVG output every frame (headless Chromium) into CSS `@keyframes`,
  plus a manifest (duration, frames, bytes). Oversized files are kept and reported (file size is one of the results).
  `OKR_REACT_FORMAT` accepts `svg-anim`; the existing still `svg` format is unchanged.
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

Scenarios (each renderer × each target):
1. **Load**: the existing `animation-load.spec.ts` load (40 small loops + 1 big long press, 5 s) through
   `window.__reactionLoad`, now with the probes above and the interaction script.
2. **Idle**: the same page with 0 plays for 5 s: the baseline that each renderer's cost is measured against.
3. **KR1 live noise**: `live-animation-noise.spec.ts` on the live stack with `OKR_RENDERER=<kind>`.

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
(`thorvg-worker`, `cached-blit` raster, `lottie-worker`) run at every pool size 0, 1, 2, … 16 (`poolSize`, already a
`ThorvgWorkerRenderer` option; set by `REACTION_WORKERS` in `frontend/.env`). 0 means the same engine on the main
thread (`thorvg-worker` → `thorvg-main`, `lottie-worker` → `lottie-canvas`, `cached-blit` → rasterize on the main
thread). This Mac has 8 cores (4 performance + 4 efficiency): sizes above 8 are run and marked "over core count".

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
ms/s, GPU ms/s (+ GPU %, desktop), heap/DOM/working set peak, interaction p95/INP, long tasks, animated-SVG file bytes.
Each column names its probe; missing values say why.

Then **the run list** (user, 6 Dec: "list our run"): one row per run, in the order run: run id, renderer, pool size,
target, scenario, repeat, start time, duration, status (ok / failed + reason / skipped + reason), and a link to its
raw files (`.run/bench/<run>/<run id>/`). Nothing is dropped from the list; a failed run stays visible and its cells
in the tables say "failed".

Then **the worker pick**: per worker kind × target, the 0–16 curve and the picked count with its score next to the
top score. Ends with "how far to trust it" (headless GPU differs from a real
window; worker frame counts vs presented frames; one machine).

## Calls made after the builder check (author's calls, not the user's)

- **Where interaction runs.** The `__reactionLoad` seam draws on its own layer with no chat UI, so scenarios 4 and 5
  run in the real chat (live stack, KR1-style page: real reaction bar, composer, message list, real plays). Scenarios
  1–2 stay on the seam.
- **`css` kind.** The new animated-SVG renderer registers the existing `css` kind (no new kind name).
- **Renderer, pool size and policy on packaged desktop.** No rebuild per config: the main process reads the
  `REACTION_*` keys from the process env / `.env` at startup (see Wiring) and passes them to the page.
- **Desktop tracing.** CDP tracing against Electron through Playwright's `_electron` page (CDP session) is allowed;
  if a trace cannot be taken, those cells say "missing" and `perf.sample` still fills CPU %, GPU %, memory and fps.
- **Matrix size.** The 0–16 sweep only in scenario 1 (load); every other scenario uses pool size 2. That is
  3 worker kinds × 17 sizes × 2 targets × 3 repeats = 306 sweep runs, plus 10 kinds × (load + idle + interaction +
  abort) × 2 targets × 3 = 240, plus 10 KR1 live runs × 3 = 30: about 576 runs. At ~30–40 s each (launch included)
  that is roughly 5–6 h sequential, so `bench:renderers` takes `--only sweep|kinds|kr1` and `--resume <run>` (skips
  run ids already `ok` in `results.json`) to split it over several sittings.

## Left to the builder

- Exact trace categories and the SQL/JS that turns a trace into busy ms/s per thread (see
  `research_notes/Chromium animation for React chat/benchmark_harness.md` Q3–Q4).
- How the web target is launched with GPU (headless vs `--headless=new` with GPU flags); state which in the report.
- LRU size details, ticker budget and off-screen threshold for `cached-blit`, within the shape above.
- Interaction script details (number of taps, typing speed), as long as it is the same for every renderer.
