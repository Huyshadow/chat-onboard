# Reaction renderer benchmark Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Seven reaction renderers (Lottie engines × drawing strategies) behind the existing factory, picked from `frontend/.env`, measured on FPS, CPU, GPU, memory and interaction on web and desktop, with one report.

**Architecture:** Each kind is one class behind `ReactionRenderer` plus one `ReactionRendererFactory.register`. A startup config (`REACTION_RENDERER`, `REACTION_WORKERS`, `REACTION_INTERACT_STOP`) is read by the web server / Electron main and handed to the page. Playwright + CDP (plus desktop `perf.sample`) measure each run; a Node runner sequences ~489 runs and a pure report module writes `report.md`.

**Tech Stack:** TypeScript, React, Vite, Electron, `@lottiefiles/dotlottie-web` 0.82.1 (exists), `lottie-web` 5.13.0 (light builds), `tlottie` 0.3.0, Playwright, Vitest, zod/mini.

**Spec:** `docs/superpowers/specs/2026-12-06-reaction-renderer-benchmark-design.md` (9ea981b3). Read it first; this plan argues from it.

All paths below are relative to `frontend/` unless they start with `docs/`. `RA` = `src/renderer/features/chat/adapters/reaction-anim`.

## Global Constraints

- Kinds (exact names): `thorvg-main`, `thorvg-worker` (default), `cached-blit-shared`, `lottie-svg`, `lottie-canvas`, `tlottie`, `js-sprite`. `css` stays in `RendererKind`, hover pop only, not benchmarked, not registered (falls back to `static` as today). `static` stays.
- No new default: `ReactionRendererFactory.DEFAULT` stays `thorvg-worker`.
- Renderer contract (unchanged): surface mounted in `host` (or the shared row/group canvas), removed on end/stop/fail; `play()` never throws, returns null when refused; `done` never rejects; SMALL_CAP 40; one big group at a time (a new `group` replaces the old one).
- CSP: `script-src 'self' 'wasm-unsafe-eval'`, `worker-src 'self'`, `connect-src 'self'`. Only lottie-web **light** builds (no eval). All wasm and workers same-origin, Vite-hashed. Desktop workers go through `trustedWorkerUrl()`; no Trusted Types policy change.
- Controls: `frontend/.env` keys `REACTION_RENDERER=<kind>` (default `thorvg-worker`), `REACTION_WORKERS=<n>` 0–16 (default 2), `REACTION_INTERACT_STOP=0|1` (default 0). Read at startup, never baked into the build; invalid values log once and fall back. `?reactionRenderer=` and `VITE_REACTION_RENDERER` are removed.
- Pins: `lottie-web@5.13.0`, `tlottie@0.3.0` (0.4.0 is too new). Exact versions in `package.json`.
- `cached-blit-shared` caches: small LRU 16 MB (picker), big cache = the group playing now only, full size, dropped 3 s after its play ends.
- A value without a probe is "missing", never 0. No assertion or threshold is weakened for any kind.
- Benchmark code loads only behind `window.__REACTION_LOAD_E2E__` or `CHAT_OBSERVE=1` / `?observe=1`.
- Never overlap runs (shared containers, one Electron at a time). Before e2e: `rm -rf .vite out .run test-results` and copy `src/renderer/assets/reactions/` from a lottie-format checkout (`pnpm assets:reactions`).
- Never `git stash`, `git reset --hard` or `git checkout .`.

## Review Focus

1. **Asset folder in svg format** (main checkout currently is): Lottie kinds must fall back to the still, not throw; the bench must mark those runs "skipped: no lottie assets". → Task 9 test `skips with reason when assets are svg`.
2. **`REACTION_WORKERS=0` with a worker-only kind (`tlottie`)**: must not create a 0-size pool (tlottie throws on size < 1); use 1 and log once. → Task 7 test `workers 0 becomes 1 for tlottie`.
3. **Picker closed mid-play** (row host removed while the shared canvas draws): row canvas must be removed and plays settled `stopped`, no `drawImage` on a detached canvas. → Task 6 test `host removed mid-play settles stopped and drops row canvas`.
4. **Rapid long presses on different emoji** (big group replaced while its frames are still arriving from the worker): late `ImageBitmap`s for the old group are closed, not cached into the new one. → Task 6 test `late frames of a replaced group are closed`.
5. **Desktop Trusted Types refusing tlottie's worker**: `play()` returns null and the run is "blocked by CSP", never a thrown error in a tap handler. → Task 7 test `pool start refused → play returns null, logs blocked-by-csp`.

---

### Task 1: Startup config from `.env` (web + desktop) and the kind list

**Files:**
- Create: `src/shared/reaction-config.ts`, `tests/unit/reaction-config.test.ts`
- Modify: `RA/renderer.ts` (`RendererKind`, `PlayResult`), `RA/renderer-factory.ts`, `scripts/web/server.ts:121`, `src/main/adapters/windows/main-window.ts`, `src/preload/preload.ts`, `src/renderer/main.tsx`, `src/renderer/web/main.tsx`, `.env.example`
- Test: `tests/component/reaction-renderer-factory.test.tsx`, `tests/unit/scripts/web-server.test.ts:77`

**Interfaces:**
- Produces:
  - `type RendererKind = 'thorvg-main' | 'thorvg-worker' | 'cached-blit-shared' | 'lottie-svg' | 'lottie-canvas' | 'tlottie' | 'js-sprite' | 'css' | 'static'`
  - `export const BENCH_KINDS: readonly RendererKind[]` (the 7 benchmarked kinds, in the order above) in `src/shared/reaction-config.ts`
  - `interface ReactionConfig { renderer: RendererKind; workers: number; interactStop: boolean }`
  - `parseReactionConfig(env: Record<string, string | undefined>, warn?: (reason: string) => void): ReactionConfig`
  - `DEFAULT_REACTION_CONFIG: ReactionConfig = { renderer: 'thorvg-worker', workers: 2, interactStop: false }`
  - Page side in `RA/renderer-factory.ts`: `ReactionRendererFactory.configure(c: ReactionConfig): void`, `ReactionRendererFactory.config(): ReactionConfig`, `fromEnvironment(): RendererKind` now returns `config().renderer`.
  - `RendererOptions` gains `workers?: number`. `PlayResult` gains `framesUnmeasured?: true` and `frameTimes?: number[]` (harness only). `PlayHandle` gains `pause?(): void; resume?(): void` (the interaction policy, Task 5; every kind in Tasks 2–7 implements both, and a test per kind checks that no frame is drawn between `pause()` and `resume()` and the clip continues from where it paused).
  - Web: `/api/config` → `{ chatServers, reaction: ReactionConfig }`. Desktop: `window.desktop.reactionConfig: ReactionConfig` (main passes `--reaction-config=<json>` via `webPreferences.additionalArguments`; preload parses `process.argv`).

- [ ] **Step 1: Write the failing tests**

```ts
// tests/unit/reaction-config.test.ts
it('defaults', () => expect(parseReactionConfig({})).toEqual({ renderer: 'thorvg-worker', workers: 2, interactStop: false }));
it('reads all three keys', () => expect(parseReactionConfig({ REACTION_RENDERER: 'tlottie', REACTION_WORKERS: '0', REACTION_INTERACT_STOP: '1' }))
  .toEqual({ renderer: 'tlottie', workers: 0, interactStop: true }));
it('invalid values fall back and warn once each', () => {
  const warn = vi.fn();
  expect(parseReactionConfig({ REACTION_RENDERER: 'webgl', REACTION_WORKERS: '17', REACTION_INTERACT_STOP: 'yes' }, warn)).toEqual(DEFAULT_REACTION_CONFIG);
  expect(warn).toHaveBeenCalledTimes(3);
});
it('BENCH_KINDS has the 7 kinds and not css/static', () => expect(BENCH_KINDS).toEqual(['thorvg-main','thorvg-worker','cached-blit-shared','lottie-svg','lottie-canvas','tlottie','js-sprite']));
```
In `reaction-renderer-factory.test.tsx` replace the two `?reactionRenderer` / `VITE_REACTION_RENDERER` tests with: `configure({renderer:'static',…})` → `fromEnvironment()` is `'static'`; a URL `?reactionRenderer=static` no longer changes it. In `web-server.test.ts:77` expect `{ chatServers: [...], reaction: DEFAULT_REACTION_CONFIG }`, and a second case with `REACTION_RENDERER=lottie-svg` in the server env.

- [ ] **Step 2: Run them, expect FAIL**

Run: `pnpm vitest run tests/unit/reaction-config.test.ts tests/component/reaction-renderer-factory.test.tsx tests/unit/scripts/web-server.test.ts`
Expected: FAIL (module not found / old shape).

- [ ] **Step 3: Implement** the interfaces above. Web entry: `await fetch('/api/config')` once before `root.render`, then `ReactionRendererFactory.configure(json.reaction ?? DEFAULT_REACTION_CONFIG)`. Desktop entry: `configure(window.desktop.reactionConfig ?? DEFAULT_REACTION_CONFIG)` before render. Main reads `process.env` (Electron main does not load `.env` itself: add `process.loadEnvFile?.('.env')` guarded by `existsSync` in dev/unpackaged, and for packaged runs the bench passes the keys in the process env). Document the three keys in `.env.example`.

- [ ] **Step 4: Run the tests, expect PASS**; also `pnpm typecheck`.

- [ ] **Step 5: Commit** `feat(reacts): renderer, workers and interact-stop from .env at startup`

---

### Task 2: `thorvg-main` (same player, in-page port) and `REACTION_WORKERS`

**Files:**
- Create: `RA/in-page-port.ts`, `tests/component/thorvg-main-renderer.test.tsx`
- Modify: `RA/thorvg-worker-renderer.ts`, `RA/lottie-player.ts` (`LottieConfig.canvas: OffscreenCanvas | HTMLCanvasElement`), `RA/renderer-factory.ts`

**Interfaces:**
- Consumes: `ReactionConfig.workers` (Task 1).
- Produces:
  - Protocol: requests `{ type: 'pause' | 'resume'; id: number }`; `createLottiePlayer` stops/restarts that play's tick and shifts its clock by the paused time.
  - `interface WorkerPort { postMessage(msg: WorkerRequest, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<unknown>) => void) | null; onerror: (() => void) | null; onmessageerror: (() => void) | null; terminate(): void }`
  - `createInPagePort(): WorkerPort` — runs `createLottiePlayer` with a main-thread `DotLottie` (wasm via `setWasmUrl`, same import as the worker); replies are delivered with `queueMicrotask` as `MessageEvent`-shaped `{ data }`.
  - `ThorvgWorkerRenderer` constructor option `makeWorker?: () => WorkerPort`, and `kind?: 'thorvg-worker' | 'thorvg-main'`.
  - Registration: `'thorvg-worker'` → `poolSize: opts.workers ?? 2`, and `workers === 0` makes the `thorvg-main` renderer instead; `'thorvg-main'` → `new ThorvgWorkerRenderer({ ...opts, kind: 'thorvg-main', poolSize: 1, makeWorker: createInPagePort })`.

- [ ] **Step 1: Write the failing test**: `thorvg-main` with a fake `DotLottie` (inject through `createInPagePort(deps)` test seam): `play()` mounts one canvas in host, does NOT call `transferControlToOffscreen`, ends with `outcome 'ended'` and `frames > 0`; `create('thorvg-worker', { workers: 0 }).kind === 'thorvg-main'`; `workers: 5` → five lazily-started workers after 5 plays (count `makeWorker` calls).
- [ ] **Step 2: Run** `pnpm vitest run tests/component/thorvg-main-renderer.test.tsx tests/component/thorvg-worker-renderer.test.tsx` → FAIL.
- [ ] **Step 3: Implement.** In the renderer, transfer the canvas only when `kind === 'thorvg-worker'`; the in-page port receives the `HTMLCanvasElement` itself in `PlayMsg.canvas` (widen the type to `OffscreenCanvas | HTMLCanvasElement`). Main-thread plays push `performance.now()` per drawn frame into `frameTimes` when `window.__REACTION_LOAD_E2E__` or observe is on.
- [ ] **Step 4: Run** → PASS (existing thorvg-worker tests unchanged and green).
- [ ] **Step 5: Commit** `feat(reacts): thorvg-main renderer and REACTION_WORKERS pool size`

---

### Task 3: `lottie-svg` and `lottie-canvas`

**Files:**
- Create: `RA/lottie-web-renderer.ts`, `tests/component/lottie-web-renderer.test.tsx`
- Modify: `package.json` (`"lottie-web": "5.13.0"`), `RA/renderer-factory.ts`

**Interfaces:**
- Produces: `class LottieWebRenderer implements ReactionRenderer` with `constructor(opts: RendererOptions & { mode: 'svg' | 'canvas'; load?: (mode) => Promise<LottieWebModule> })`; `kind` is `'lottie-svg'` or `'lottie-canvas'`. Default `load` = dynamic `import('lottie-web/build/player/lottie_light')` / `lottie_light_canvas` (so the default build does not fetch them unless picked). Animation data comes from `fetch(src).then(r => r.json())`, cached per src.

- [ ] **Step 1: Write the failing tests** with a fake `load` returning a fake `loadAnimation`: mounts one container per play in host; `enterFrame` events count `frames`; `complete` → `ended`; `stop()` → `stopped` and container removed; 41st small play returns null and `stats().refused === 1`; a second big group stops the first; a rejected `load` → `failed`, `done` resolves, `play` did not throw.
- [ ] **Step 2: Run** `pnpm vitest run tests/component/lottie-web-renderer.test.tsx` → FAIL.
- [ ] **Step 3: Implement.** `renderer: mode`, `loop: r.loop`, `autoplay: true`, `rendererSettings.preserveAspectRatio: 'xMidYMid meet'`; canvas mode sets `rendererSettings.context` unset (lottie-web makes the canvas) and scales by `dpr`. Record `frameTimes` in harness mode like Task 2.
- [ ] **Step 4: Run** → PASS; `pnpm install` lockfile updated; `pnpm typecheck`.
- [ ] **Step 5: Commit** `feat(reacts): lottie-web light SVG and canvas renderers`

---

### Task 4: `js-sprite` asset format and renderer

**Files:**
- Modify: `scripts/import-reaction-assets.mjs` (add `--format sprite`), `tests/unit/scripts/import-reaction-assets.test.ts`, `scripts/okr/common.sh:9-12` (accept `sprite`), `src/renderer/features/chat/presentation/reactions/reaction-assets.ts`
- Create: `scripts/bake-sprites.mjs`, `RA/js-sprite-renderer.ts`, `RA/frame-ticker.ts`, `tests/component/js-sprite-renderer.test.tsx`

**Interfaces:**
- Produces:
  - Asset layout for `sprite` format (author's call: a **superset** of `lottie`, so every kind runs from one build): the lottie files plus `<key>/<clip>.sprite.webp` and `<key>/<clip>.sprite.json` = `{ frames: number; fps: number; columns: number; cell: number }`; `.format` = `sprite`.
  - `reactionSprite(key: string, file: ReactionClipFile): { sheet: string; manifest: string } | null` in `reaction-assets.ts`.
  - `createFrameTicker(raf = requestAnimationFrame): { add(fn: (now: number) => boolean): () => void }` — ONE shared rAF loop; `fn` returns false to leave; the loop stops when empty. Also used by Task 6.
  - `class JsSpriteRenderer implements ReactionRenderer` (`kind 'js-sprite'`): one `<div>` per play with `background-image: sheet`, `background-size: columns*cell px`, the ticker sets `background-position` to `frame = floor(elapsed * fps / 1000) % frames`.
- Bake: headless Chromium (Playwright `chromium`, already a devDependency) renders each clip with lottie-web canvas at cell = 2 × 112 = 224 px, every frame, into a WebP sheet; the script prints sheet bytes and decoded bytes (`w × h × 4`) per clip.

- [ ] **Step 1: Failing tests**: import script `--format sprite` writes the lottie files AND a `.sprite.json` per clip with `{frames: 120, fps: 60}` for the fixture hover (use the existing test fixture dir; stub the bake with `BAKE_SPRITES_FAKE=1` writing a 1×1 sheet); `--format webgl` still exits 1. Renderer: with a fake raf, after 500 ms a 60 fps 120-frame clip shows frame 30's position; `loop:false` ends after `frames/fps` s with `frames === 120`; one rAF loop for 10 plays (fake raf called once per tick, not 10×).
- [ ] **Step 2: Run** `pnpm vitest run tests/unit/scripts/import-reaction-assets.test.ts tests/component/js-sprite-renderer.test.tsx` → FAIL.
- [ ] **Step 3: Implement** as specified; missing sprite for a clip → `play` returns null (still shows) and logs once.
- [ ] **Step 4: Run** → PASS. Then `node scripts/import-reaction-assets.mjs --format sprite` once for real and note the printed bytes in the commit body.
- [ ] **Step 5: Commit** `feat(reacts): js-sprite renderer and sprite asset format`

---

### Task 5: Interaction stop policy (`REACTION_INTERACT_STOP`)

**Files:**
- Create: `RA/interact-stop-renderer.ts`, `tests/component/interact-stop-renderer.test.tsx`
- Modify: `src/renderer/features/chat/presentation/reactions/renderer-context.tsx`

**Interfaces:**
- Consumes: `ReactionRendererFactory.config().interactStop` (Task 1).
- Produces: `withInteractStop(inner: ReactionRenderer, on: boolean, deps?: { io?: typeof IntersectionObserver; root?: Document; idleMs?: number }): ReactionRenderer` — identity when `on` is false. When on (spec goal 1b): one shared IntersectionObserver stops plays whose host leaves the screen; a `scroll` (capture, passive) calls `pause()` on every other running play and `resume()` after `idleMs` (150) with no scroll; a play whose handle has no `pause` is stopped instead and counted; a `pointerdown` on a playing host stops that play. In harness mode each action emits `interact.stop {reason: 'offscreen'|'tap', at}` / `interact.pause {at}` so the bench can measure abort latency.
- Wrapping order in `pageDefault`: `withObservation(withInteractStop(create(...), config.interactStop), probe)`.

- [ ] **Step 1: Failing tests** with a fake IO and a fake inner renderer: off → returns `inner` itself; on → host leaving the screen stops it; a scroll pauses the other plays and 150 ms of no scroll resumes them; a handle without `pause` is stopped instead; pointerdown on host stops that play; a stopped play's `done` still resolves `stopped`.
- [ ] **Step 2: Run** `pnpm vitest run tests/component/interact-stop-renderer.test.tsx` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(reacts): interaction stop policy behind REACTION_INTERACT_STOP`

---

### Task 6: `cached-blit-shared`

**Files:**
- Create: `RA/frame-cache.ts`, `RA/shared-canvas.ts`, `RA/cached-blit-renderer.ts`, `tests/component/frame-cache.test.ts`, `tests/component/cached-blit-renderer.test.tsx`
- Modify: `RA/protocol.ts`, `RA/lottie-player.ts` (+ a `frames` handler), `RA/reaction-lottie.worker.ts`, `src/renderer/features/chat/presentation/components/FramePicker.tsx` (menu `span` gets `data-reaction-row=""`), `RA/renderer-factory.ts`

**Interfaces:**
- Consumes: `createFrameTicker` (Task 4), `WorkerPort` / `createInPagePort` (Task 2) for `workers === 0`.
- Produces:
  - Protocol: request `{ type: 'frames'; id: number; src: string; width: number; height: number; from: number; count: number }`; reply `z.object({ type: z.literal('frame'), id: z.number(), index: z.number(), total: z.number(), fps: z.number(), bitmap: z.instanceof(ImageBitmap) })` (bitmap transferred worker→page; the page never transfers cached bitmaps back).
  - `class FrameCache { constructor(opts: { smallBytes: number /* 16 MB */; bigDropMs: number /* 3000 */; now?: () => number; setTimeout?: … }); get(key: FrameKey): ImageBitmap | undefined; put(key: FrameKey, bmp: ImageBitmap, big: boolean): void; setBigGroup(group: string | null): void; groupEnded(group: string): void; stats(): { smallBytes: number; bigBytes: number; hits: number; misses: number; evictions: number } }`, `type FrameKey = \`${string}|${number}x${number}|${number}\`` (src | w×h | frame). Bytes = `w × h × 4`. Small = LRU by bytes, evicted bitmaps `close()`d. Big = only `setBigGroup`'s frames; a new group closes the old group's frames; `groupEnded` closes them after `bigDropMs`.
  - `class SharedCanvases` — `acquire(owner: HTMLElement, cssW: number, cssH: number): { ctx: CanvasRenderingContext2D; offsetOf(host: HTMLElement): { x: number; y: number }; release(): void }`. Owner = `host.closest('[data-reaction-row]')` for small plays, the group's host for big plays; one canvas per owner, absolutely positioned over it, `pointer-events: none`, removed on the last `release()` or when the owner is detached (checked each tick).
  - `class CachedBlitRenderer implements ReactionRenderer` (`kind 'cached-blit-shared'`), pool of `opts.workers` workers (0 → in-page port). Per tick: for each live play, frame = `floor(elapsed * fps / 1000)`; cache hit → `drawImage`; miss → request a window of the next 30 frames once and draw nothing for that play this tick. `PlayResult` adds `firstPlay: boolean` (no hit on its first frame) and the harness `frameTimes`; renderer `cacheStats()` exposed for the bench.
- No `[data-reaction-row]` ancestor (bubble pill tap) → the play's own host is the owner (one canvas, like today).

- [ ] **Step 1: Failing tests** (`frame-cache.test.ts`, fake bitmaps `{ width, height, close: vi.fn() }`): 16 MB budget evicts least-recently-used small frames and closes them; big frames never count against or evict small; `setBigGroup('b')` closes group `a`'s frames; `groupEnded('b')` closes them after 3000 ms (fake timers), not before; hits/misses counted. Renderer tests (fake worker port, fake ticker): two plays in one `[data-reaction-row]` mount ONE canvas; a play outside a row mounts its own; effect+activate of one group share ONE canvas and draw effect then activate; second play of the same src at the same size is `firstPlay: false` and sends no `frames` request; **Review Focus 3**: owner removed mid-play → plays settle `stopped`, canvas gone, no further `drawImage`; **Review Focus 4**: frames arriving for a replaced group are `close()`d, not cached.
- [ ] **Step 2: Run** `pnpm vitest run tests/component/frame-cache.test.ts tests/component/cached-blit-renderer.test.tsx tests/web/reaction-lottie-worker.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Worker side: reuse `createLottiePlayer`'s file cache; for `frames`, `setFrame(i)` on an OffscreenCanvas of `width×height` and `transferToImageBitmap()` per frame. Add `data-reaction-row` in `FramePicker.tsx` with a one-line comment that it groups the picker for the shared canvas.
- [ ] **Step 4: Run** → PASS; `pnpm typecheck`.
- [ ] **Step 5: Commit** `feat(reacts): cached-blit-shared renderer (shared frame cache, one canvas per row/group)`

---

### Task 7: `tlottie`

**Files:**
- Create: `RA/tlottie-renderer.ts`, `tests/component/tlottie-renderer.test.tsx`
- Modify: `package.json` (`"tlottie": "0.3.0"`), `vite.renderer.config.ts` and `vite.browser.config.ts` (`optimizeDeps.exclude: ['tlottie']`), `RA/renderer-factory.ts`

**Interfaces:**
- Produces: `class TLottieRenderer implements ReactionRenderer` (`kind 'tlottie'`), `constructor(opts: RendererOptions & { lib?: () => Promise<TLottieLib> })`, default `lib` = dynamic `import('tlottie')`. `class TrustedTLottiePool extends TLottieWorkerPool` overriding `getWorker(): Worker` to round-robin its own workers started with `new Worker(trustedWorkerUrl(tlottieWorkerUrl), { type: 'module' })`, where `tlottieWorkerUrl` is `import('tlottie/dist/core/assets/tlottie.worker-*.js?url')` resolved via `import.meta.glob(..., { query: '?url', import: 'default', eager: true })`; size = `max(1, opts.workers ?? 1)`; `initializeTLottie({ pool, wasmUrl })` with `wasmUrl` from `tlottie/wasm?url&no-inline`. Each play: a `<canvas>` in host, `new TLottie({ canvas, src, loop, autoplay: true, pool, wasmUrl, forceRender: true })`; `complete` → `ended`, `error` → `failed`; result `framesUnmeasured: true`, `frames: 0`.

- [ ] **Step 1: Failing tests** with a fake `lib`: one canvas per play; `complete` → `ended` with `framesUnmeasured: true`; caps and big-group replacement as the other kinds; **Review Focus 2**: `workers: 0` → pool size 1 and one `log('reaction-anim-failed', { reason: 'tlottie-workers-0' })`; **Review Focus 5**: `getWorker` throwing (Trusted Types refusal) → `play()` returns null, `stats().failed === 1`, log reason `blocked-by-csp`.
- [ ] **Step 2: Run** `pnpm vitest run tests/component/tlottie-renderer.test.tsx` → FAIL.
- [ ] **Step 3: Implement**; check by eye once that like/heart clips draw the same as `thorvg-worker` (mattes, effects) and note the result in the commit body.
- [ ] **Step 4: Run** → PASS; `pnpm web` with `REACTION_RENDERER=tlottie` loads with no CSP errors in the console; `pnpm package` + desktop launch with the same env, same check. If desktop still refuses, keep the code, and the bench records "blocked by CSP".
- [ ] **Step 5: Commit** `feat(reacts): tlottie renderer on a trusted worker pool`

---

### Task 8: Measuring probes (trace, memory, interaction, desktop perf.sample)

**Files:**
- Create: `tests/e2e/reaction/bench/trace.ts`, `tests/e2e/reaction/bench/metrics.ts`, `tests/e2e/reaction/bench/interact.ts`, `tests/unit/reaction/bench-trace.test.ts`
- Modify: `tests/e2e/reaction/probes.ts` (add Event Timing + DOM/canvas counts)

**Interfaces:**
- Produces:
  - `startTrace(page: Page): Promise<{ stop(): Promise<TraceEvent[]> }>` (CDP `Tracing.start` with categories `devtools.timeline,disabled-by-default-devtools.timeline.frame,toplevel,viz,gpu`).
  - `busyByThread(events: TraceEvent[], from: number, to: number): { mainMsPerS: number | null; workerMsPerS: number | null; gpuMsPerS: number | null }` — sums top-level `RunTask` durations per thread name (`CrRendererMain`, `DedicatedWorker thread`, `VizCompositorThread`/`CrGpuMain`); `null` = missing.
  - `presentedFrames(events, from, to): { presented: number; dropped: number } | null`.
  - `sampleMemory(page): Promise<{ heapUsedMb: number; domNodes: number; canvases: number }>` (CDP `Performance.getMetrics` + `document.querySelectorAll('canvas').length`).
  - `runInteraction(page: Page): Promise<{ inputs: { type: string; at: number; delay: number; processing: number; presentation: number }[]; inp: number | null }>` — fixed script, same for every kind: 6 taps on the reaction bar 400 ms apart, type 20 chars at 50 ms/char into the composer, 3 wheel scrolls of 600 px.
  - `perfSamples(runId: string, from: number, to: number): Promise<PerfSample[]>` reading the collector's output (desktop only).
  - `freezeDuringInput(frameTimes: number[], inputs): { maxGapMs: number; framesLost: number }`.

- [ ] **Step 1: Failing unit test** on a recorded fixture trace (commit a small trimmed JSON in `tests/unit/reaction/fixtures/trace-small.json`): `busyByThread` gives the known sums; a trace without GPU thread → `gpuMsPerS: null` (not 0); `freezeDuringInput([0,16,33,200,216], [{at:40,…}])` → `maxGapMs 167`, `framesLost 9`.
- [ ] **Step 2: Run** `pnpm vitest run tests/unit/reaction/bench-trace.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `test(reacts): bench probes for CPU/GPU/memory/interaction from CDP traces`

---

### Task 9: Bench scenarios in the real chat app (idle, load, interaction, abort; web + desktop)

> Changed 6 Dec (user: "it should be benchmark on real chat app"): every scenario runs in the real chat on the live stack,
> built on the KR1 live harness; the load seam is not used.

**Files:**
- Create: `tests/e2e/reaction/renderer-bench.spec.ts`, `tests/e2e/reaction/bench/drive.ts`
- Modify: `tests/e2e/reaction/live.ts` (pass `REACTION_*` env to the web server / desktop app it starts), `tests/e2e/reaction/animation-load.spec.ts` (KINDS from `BENCH_KINDS`, kind via env not URL; its gate unchanged)

**Interfaces:**
- Consumes: probes (Task 8), `BENCH_KINDS` (Task 1), live helpers (`liveEnv`, `addUsers`, `createGroup`, `WireDevice`, `startCsProxy`, `startLiveWeb`, `openLiveDevice`, `openBar`, `messageRows`, `chipOf`, `runNoise`, `clientMode`).
- Produces:
  - `drive.ts`: `setupConversation(env, run): Promise<{ page, target, wires, close() }>` (viewer + reactor + 12 noise devices, a reacted target message plus fillers, as KR1), `driveLoad(page, target, seconds): Promise<void>` (fixed schedule: open the picker and hold 1.5 s, long press 480 ms, 3 pill taps 300 ms apart, repeat), `driveIdle(page, seconds)`.
  - One JSON per run at `.run/bench/<run>/<runId>/result.json` (shape below). The spec reads `BENCH_KIND`, `BENCH_WORKERS`, `BENCH_SCENARIO`, `BENCH_TARGET` (`web`|`desktop` → `clientMode`), `BENCH_REPEAT`, `BENCH_RUN`, `BENCH_RUN_ID` and runs exactly one scenario; the page sets `window.__REACTION_LOAD_E2E__` (init script) so main-thread kinds record frame times.
  - `result.json`: `{ runId, kind, workers, target, scenario: 'idle'|'load'|'interaction'|'abort-off'|'abort-on', repeat, status: 'ok'|'failed'|'skipped', reason?, startedAt, durationMs, measures: { pageFpsMin, pageFpsP5, pageFpsAvg, playFpsMin, droppedPct, mainMsPerS, workerMsPerS, gpuMsPerS, gpuPct?, heapPeakMb, domPeak, canvasPeak, workingSetMb?, inputP95, inp, longTasks, maxFreezeMs, framesLost, abortLatencyMs?, cpuDropMsPerS?, firstPlay?, repeatPlay?, cache? }, missing: Record<string, string> }` — every measure `number | null`; null has its reason in `missing`.
  - Play results come from the observer events (`anim.end` per play, `interact.*`), read from the page's probe.

- [ ] **Step 1: Failing check**: `BENCH_KIND=thorvg-worker BENCH_SCENARIO=idle BENCH_TARGET=web bash scripts/test-live.sh ui tests/e2e/reaction/renderer-bench.spec.ts` → fails (spec missing). **Review Focus 1**: with `.format` = `svg`, the spec writes `status: 'skipped', reason: 'no lottie assets'` and passes.
- [ ] **Step 2: Implement** `drive.ts` and the spec; `animation-load.spec.ts` keeps its thresholds and assertions unchanged, only the kind source changes.
- [ ] **Step 3: Run** idle + load for `thorvg-worker` on web and desktop (clean build first) and check `result.json` has non-null fps, main/worker CPU and memory; desktop also `gpuPct` and `workingSetMb`.
- [ ] **Step 4: Run** `pnpm playwright test tests/e2e/reaction/animation-load.spec.ts` → same pass/fail as on main for `thorvg-worker`.
- [ ] **Step 5: Commit** `test(reacts): renderer bench scenarios in the real chat (idle, load, interaction, abort)`

---

### Task 10: Runner, report and worker pick (`pnpm bench:renderers`)

**Files:**
- Create: `scripts/bench/renderers.mjs`, `scripts/bench/report.mjs`, `tests/unit/scripts/bench-report.test.ts`
- Modify: `package.json` (`"bench:renderers": "node scripts/bench/renderers.mjs"`), `scripts/okr/common.sh` (`OKR_RENDERER`, `OKR_WORKERS`, `OKR_INTERACT_STOP` validated like `OKR_REACT_FORMAT`, exported as `REACTION_*`, added to the run id), `.gitignore` (`.run/bench/` already under `.run`)

**Interfaces:**
- Consumes: `result.json` shape (Task 9), `BENCH_KINDS`.
- Produces:
  - `renderers.mjs [--only sweep|kinds|kr1] [--resume <run>] [--repeats 3]`: builds the run list in a fixed order (sweep: `thorvg-worker` 0–16, `cached-blit-shared` 0–16, `tlottie` 1–16, load only, web then desktop; kinds: 7 kinds × idle, load, interaction, abort-off, abort-on × web, desktop at workers 2; kr1: 7 × `scripts/okr/kr1-animation.sh` with `OKR_RENDERER`), runs each sequentially (each through `scripts/test-live.sh ui`, the live stack up once) with `REACTION_*` + `BENCH_*` in the child env (never edits `.env`), continues on failure, skips run ids already `ok` with `--resume`, writes `.run/bench/<run>/results.json` (all runs, in order) and calls `report.mjs`.
  - `report.mjs`: `pickWorkers(rows: SweepRow[]): { kind, target, picked: number, pickedScore, topSize, topScore }[]` — rank by play fps min (higher), then main+worker CPU ms/s (lower), then memory peak (lower), on the median of repeats; pick the smallest size within 5% of the top score; overlapping min–max spreads → smaller wins; sizes > 8 marked "over core count". `renderReport(results): string` writes, in order: one table per target (columns per spec "Report", each column naming its probe, missing cells say why), `cached-blit-shared` first vs repeat rows + cache hits/evictions, the run list (every run, failed/skipped with reason, link to its folder), the worker pick with the 0–16 curve per kind × target, KR2–KR5 note (renderer-independent), and "how far to trust it" (headless GPU vs real window, worker frames vs presented frames, one machine).

- [ ] **Step 1: Failing tests** in `bench-report.test.ts`: `pickWorkers` on rows `{1: 50 fps, 2: 59, 3: 60, 4: 60}` (same CPU/mem) picks 2 (59 within 5% of 60); spread overlap between 2 and 3 → 2; a `null` fps row ranks last; `renderReport` keeps a failed run in the run list and prints `failed: <reason>` in its cells; a null measure prints `missing (<why>)`, never `0`.
- [ ] **Step 2: Run** `pnpm vitest run tests/unit/scripts/bench-report.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS. Smoke: `pnpm bench:renderers --only kinds --repeats 1` limited by `BENCH_KINDS_ONLY=thorvg-worker,js-sprite` (an env filter for smoke runs) → `report.md` has both kinds on web and desktop.
- [ ] **Step 5: Commit** `feat(reacts): bench:renderers runner, report and worker pick`

---

### Task 11: Docs and the full run

**Files:**
- Modify: `docs/superpowers/specs/2026-12-06-reaction-renderer-benchmark-design.md` (only if the build changed a call), frontend `README.md` (bench section: keys, `pnpm bench:renderers`, `--only/--resume`), `.env.example` (done in Task 1; check)

- [ ] **Step 1:** Clean build (`rm -rf .vite out .run test-results`), `pnpm assets:reactions --format sprite`, then `pnpm test`, `pnpm typecheck`, `pnpm lint` → all green (with `set -o pipefail` if piped).
- [ ] **Step 2:** Start the full run in the background: `pnpm bench:renderers` (~4–5 h, 489 runs); resume with `--resume <run>` if interrupted. Do not run demos, chaos or other live e2e meanwhile.
- [ ] **Step 3:** Read `report.md`; list every failed/skipped run with its reason in the completion report.
- [ ] **Step 4: Commit** `docs(reacts): renderer bench how-to` (results stay in `.run/`, not committed). The Notion write-up (v2 hub §5) follows with the findings-writeup skill after the user reads the report.
