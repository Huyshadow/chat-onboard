# css-sprite under CPU pressure — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** While the CPU signals say the CPU is under pressure, new reaction plays use device-baked sprite sheets stepped by a compositor-only CSS `transform` animation instead of ThorVG, so they keep moving when the worker and main thread get no CPU.

**Architecture:** `page-power.ts` derives a render mode (`thorvg` | `sprite`) from the CPU signals alone, with the ladder's own hold/climb timing. A switch renderer in front of the ThorVG renderer sends each new play to a new `css-sprite` renderer when the mode is `sprite` and that clip's sheet is baked. Sheets are baked from real play requests by one dedicated worker, only at full CPU and idle, and stored in Cache Storage.

**Tech Stack:** TypeScript, React, Vite workers, dotlottie-web (ThorVG wasm), OffscreenCanvas, Cache Storage, Vitest (+ jsdom), Playwright on Electron.

**Spec:** `docs/superpowers/specs/2026-12-15-react-css-sprite-power-design.md`

All paths below are relative to `frontend/`. `lib/` = `src/renderer/lib/reaction-anim/`.

## Global Constraints

- Everything is off unless `REACTION_POWER_LADDER=1` **and** `REACTION_POWER_SPRITES=1` (new key, default `1`). With either off: no switch, no store opened, nothing baked; `pageRenderer()` builds exactly what it builds today.
- CPU signals = `cpu` pressure and `speedLimit` only. `thermal`, battery, Low Power Mode, memory, OOM never pick sprites.
- Ladder levels and `powerLimits()` are unchanged; the switch obeys whatever limits it is given.
- A running play never changes renderer.
- Sheet ≤ 2048 px per side; at most 8 distinct sheets live in running sprite plays.
- Bake only while the render mode is `thorvg` **and** the CPU ladder is at full, the page is visible, in idle time; one clip at a time; never blocks a play.
- No server, pack or asset-sync change. No new download.
- Only `transform` is animated by css-sprite (no `background-position`, no `left/top`).
- Do not write "like Zalo" into code comments or docs.
- Never run `git stash`, `git reset --hard` or `git checkout .`. Use `set -o pipefail` when piping test output.

## Review Focus

1. **Mode flips while plays run** — a ThorVG play started before the flip keeps running on ThorVG to its end, and vice versa. → Task 6 test `a running play keeps its renderer when the mode flips`.
2. **Index says baked but the cache entry is gone** (browser evicted Cache Storage) — the play falls back to ThorVG, the key leaves the index and is queued again. → Task 6 test `an evicted sheet falls back to ThorVG and is queued again`.
3. **No Cache Storage** (not a secure context) — no store, the switch always uses ThorVG, nothing is baked, nothing throws. → Task 2 test `openSpriteStore returns null without caches`; Task 6 test `without a store every play is ThorVG`.
4. **A clip too big for a 2048 px grid, or a bake that fails/times out** — it is not retried in a loop; it plays on ThorVG for the rest of the session. → Task 4 test `a refused or failed key is never queued again this session`.
5. **CPU pressure arrives during a bake** — the current clip finishes (or is dropped), no new bake starts until the CPU ladder is back at full. → Task 4 test `pressure pauses the queue after the current clip`.

---

### Task 1: Render mode from the CPU signals

**Files:**
- Modify: `src/shared/reaction-config.ts` (doc block, `ReactionConfig`, `DEFAULT_REACTION_CONFIG`, `KEYS`)
- Modify: `lib/core/power-ladder.ts` (add `cpuSignals`, `RenderMode`)
- Modify: `lib/page-power.ts`
- Modify: `lib/page-wiring.ts` (add `setPageRenderMode`, `pageRenderMode`)
- Modify: `src/renderer/main.tsx`, `src/renderer/web/main.tsx` (`onMode` → `<html data-reaction-render>`)
- Test: `tests/web/power-ladder.test.ts`, `tests/component/page-power.test.tsx`, existing reaction-config test file

**Interfaces:**
- Produces:
  - config `powerSprites: boolean`, env `REACTION_POWER_SPRITES=0|1`, default `true`
  - `export type RenderMode = 'thorvg' | 'sprite'` (power-ladder.ts)
  - `export function cpuSignals(s: PowerSignals): PowerSignals` → only `cpu` and `speedLimit` copied
  - `PagePowerDeps.onMode?(mode: RenderMode): void`
  - `export function setPageRenderMode(factory: ReactionRendererFactory, mode: RenderMode): void` and `export function pageRenderMode(factory): RenderMode` (default `'thorvg'`) in page-wiring.ts
  - observe event `anim.render_mode { mode, from }`

- [ ] **Step 1: Write failing tests**
  - power-ladder.test.ts `cpuSignals keeps only cpu and speedLimit`: `cpuSignals({ thermal: 'serious', onBattery: true, freeMemPct: 3, cpu: 'critical', speedLimit: 40 })` equals `{ cpu: 'critical', speedLimit: 40 }`; `cpuSignals({ thermal: 'critical' })` equals `{}`.
  - page-power.test.tsx (fake timers, fake PressureObserver as the existing tests do), config `{ powerLadder: true, powerSprites: true, powerCpuHoldMs: 10_000, powerUpMs: 60_000 }`:
    - `cpu serious held 10 s → mode sprite`: `onMode` last called with `'sprite'` after 10 000 ms, not before; `pageRenderMode(factory) === 'sprite'`.
    - `heat alone never picks sprite`: machine signals `{ thermal: 'critical' }` → level `minimal`, `onMode` never called with `'sprite'`.
    - `speedLimit 80 → sprite at once` (machine signals have no hold).
    - `back to thorvg after powerUpMs of nominal cpu`: after `'sprite'`, cpu `nominal` → still `'sprite'` at 59 s, `'thorvg'` at ≥ 60 s (+ POWER_CHECK_MS slack).
    - `powerSprites false → onMode never called`.
  - reaction-config test: `REACTION_POWER_SPRITES=0` → `powerSprites === false`; unset → `true`.
- [ ] **Step 2: Run** `pnpm vitest run tests/web/power-ladder.test.ts tests/component/page-power.test.tsx` — Expected: FAIL (`cpuSignals` not exported, `onMode` not called).
- [ ] **Step 3: Implement.** In `startPagePower`, keep a second `createPowerLadder({ upMs: c.powerUpMs, now })` (`cpuLadder`). In `check()`: `const cpuLevel = cpuLadder.update(targetLevel(cpuSignals(signals), c))`; `mode = cpuLevel === 'full' ? 'thorvg' : 'sprite'`; on change (and only when `c.powerSprites`) call `setPageRenderMode`, emit `anim.render_mode`, call `deps.onMode`. `watch()` keeps the interval while **either** ladder is below its target. Both entry points set `document.documentElement.dataset.reactionRender = mode`. Add the key to the doc block under the ladder keys: `REACTION_POWER_SPRITES=0|1  default 1; with the ladder on, new plays use baked sprite sheets while the CPU signals alone ask for reduced or minimal`.
- [ ] **Step 4: Run** the same command — Expected: PASS. Then `set -o pipefail; pnpm test 2>&1 | tail -5` — Expected: all pass.
- [ ] **Step 5: Commit** `feat(reactions): render mode from the CPU signals (REACTION_POWER_SPRITES)`

---

### Task 2: Sprite sheet store

**Files:**
- Create: `lib/sprites/sprite-store.ts`
- Test: `tests/web/sprite-store.test.ts`

**Interfaces:**
- Consumes: `PartCacheStorage` type from `@shared/react-part-cache`
- Produces:
  ```ts
  export interface SpriteManifest { frames: number; fps: number; columns: number; rows: number; cell: number } // cell = px side
  export interface SpriteSource { src: string; file: ReactionClipFile; width: number; height: number } // CSS px
  export function spriteKey(s: SpriteSource, dpr: number): string            // `${src}|${file}|${round(w*dpr)}x${round(h*dpr)}`
  export interface SpriteStore {
    has(key: string): boolean;                                                // in-memory index, sync
    get(key: string): Promise<{ sheet: Blob; manifest: SpriteManifest } | undefined>; // undefined also drops the key from the index
    put(key: string, sheet: Blob, manifest: SpriteManifest): Promise<void>;
    readonly size: number;
  }
  export const SPRITE_CACHE = 'chat-react-sprites';
  export const MAX_SPRITES = 200;
  export function openSpriteStore(caches: PartCacheStorage | undefined): Promise<SpriteStore | null>;
  ```
  Cache request keys: `/__react-sprites/<encodeURIComponent(key)>` (sheet, `image/webp`) and the same + `.json` (manifest). The index is loaded from the cache's `keys()` at open (extend the local storage type with `keys(): Promise<readonly { url: string }[]>` and `delete(key): Promise<boolean>`).

- [ ] **Step 1: Write failing tests** (in-memory fake `caches`):
  - `spriteKey rounds to device px`: `spriteKey({ src: 'r/ab', file: 'center.json', width: 28, height: 28 }, 1.5)` → `'r/ab|center.json|42x42'`.
  - `put then has and get`: after `put`, `has(key)` true, `get(key)` returns the same manifest and a Blob of the same size.
  - `index survives reopen`: a second `openSpriteStore` on the same fake has the key before any `get`.
  - `get of an evicted entry drops the key`: delete the entry in the fake behind the store's back → `get` → `undefined`, then `has` false.
  - `keeps the newest MAX_SPRITES`: put 201 → `size === 200`, the first key gone.
  - `openSpriteStore returns null without caches`: `openSpriteStore(undefined)` → `null`; a `caches.open` that rejects → `null`.
- [ ] **Step 2: Run** `pnpm vitest run tests/web/sprite-store.test.ts` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `lib/sprites/sprite-store.ts`; insertion order of a `Map` is the age order.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(reactions): sprite sheet store in Cache Storage`

---

### Task 3: Bake a sheet in the animation worker

**Files:**
- Create: `lib/sprites/sprite-grid.ts`
- Modify: `lib/core/protocol.ts` (`SpriteMsg`, reply `sprite`)
- Modify: `lib/workers/lottie-player.ts` (handle `sprite`)
- Test: `tests/web/sprite-grid.test.ts`, `tests/web/lottie-player-sprite.test.ts`

**Interfaces:**
- Consumes: `SpriteManifest` (Task 2)
- Produces:
  ```ts
  export const MAX_SHEET_PX = 2048;
  export function spriteGrid(frames: number, cell: number, max = MAX_SHEET_PX): { columns: number; rows: number } | null;
  // protocol.ts
  export type SpriteMsg = { type: 'sprite'; id: number; src: string; data?: string; px: number }; // px = cell side in device px
  // WorkerReply gains: { type: 'sprite'; id: number; sheet: Blob; frames: number; fps: number; columns: number; rows: number; cell: number }
  ```
  `spriteGrid`: `columns = floor(max / cell)`, `rows = ceil(frames / columns)`; `null` when `cell > max`, `frames < 1`, or `rows * cell > max`. When everything fits in one row, `columns = frames`.

- [ ] **Step 1: Write failing tests**
  - sprite-grid: `spriteGrid(60, 224)` → `{ columns: 9, rows: 7 }`; `spriteGrid(5, 100)` → `{ columns: 5, rows: 1 }`; `spriteGrid(200, 224)` → `null`; `spriteGrid(10, 3000)` → `null`.
  - lottie-player-sprite (fake `create` returning an anim with `totalFrames: 10`, `duration: 0.5`, recording `setFrame` calls; fake OffscreenCanvas whose 2D ctx records `drawImage(_, x, y)` and whose `convertToBlob` returns a Blob):
    - `sprite draws every frame into its cell`: handle `{ type: 'sprite', id: 7, src: 'r/x', px: 100 }` → `setFrame` called 0..9 in order; `drawImage` at `(i % 10) * 100, 0`; reply `{ type: 'sprite', id: 7, frames: 10, fps: 20, columns: 10, rows: 1, cell: 100 }` with a Blob.
    - `padding cells repeat the last frame`: totalFrames 7 with `spriteGrid` giving 3×3 → cells 7 and 8 drawn after `setFrame(6)`.
    - `too big replies failed`: px 3000 → reply `{ type: 'failed', id, reason: 'sprite-too-big' }`, no `setFrame`.
- [ ] **Step 2: Run** `pnpm vitest run tests/web/sprite-grid.test.ts tests/web/lottie-player-sprite.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** `sprite` handler in `createLottiePlayer`: `loadAt(src, px, px, 1, data)` (it is not counted as a play and does not touch `plays`), sheet canvas `deps.offscreen?.(columns*px, rows*px) ?? new OffscreenCanvas(...)`, draw each frame from `loaded.canvas` into its cell, then the last frame into each padding cell, `convertToBlob({ type: 'image/webp', quality: 0.9 })`, post the reply. Add an `offscreen?` dep only if the existing deps have no canvas factory.
- [ ] **Step 4: Run** — Expected: PASS; `pnpm test` all pass.
- [ ] **Step 5: Commit** `feat(reactions): the animation worker bakes a clip into a sprite sheet`

---

### Task 4: Bake queue with its own worker

**Files:**
- Create: `lib/sprites/bake-queue.ts`
- Test: `tests/web/bake-queue.test.ts`

**Interfaces:**
- Consumes: `SpriteStore`, `spriteKey`, `SpriteSource` (Task 2); `SpriteMsg` / `WorkerReply` (Task 3)
- Produces:
  ```ts
  export interface BakeRequest extends SpriteSource { data?: string; dpr: number }
  export interface BakeQueue { want(r: BakeRequest): void; pending(): number; dispose(): void }
  export const BAKE_TIMEOUT_MS = 30_000;
  export const MAX_PENDING = 64;
  export function createBakeQueue(deps: {
    store: SpriteStore;
    startWorker(): { postMessage(m: SpriteMsg): void; onmessage: ((e: { data: unknown }) => void) | null; terminate(): void };
    canBake(): boolean;                       // CPU ladder at full and mode thorvg, page visible
    idle(fn: () => void): void;               // requestIdleCallback in the page
    log?(event: string, f?: object): void;
  }): BakeQueue;
  ```
  `want` ignores keys already in the store, already pending, or in the session's refused set; drops the oldest beyond `MAX_PENDING`. One bake in flight. The worker starts on the first bake and is terminated when the queue is empty. A `failed` reply or `BAKE_TIMEOUT_MS` puts the key in the refused set (timeout also terminates the worker).

- [ ] **Step 1: Write failing tests** (fake worker, fake store, `idle` = run now, fake timers):
  - `bakes one at a time and stores the sheet`: two `want`s → one `postMessage`; reply → `store.put(key, blob, { frames, fps, columns, rows, cell })`, then the second is posted.
  - `terminates the worker when empty`.
  - `skips keys already stored or pending`.
  - `a refused or failed key is never queued again this session`: `failed` reply, then `want` again → no `postMessage`; same after `BAKE_TIMEOUT_MS` with no reply.
  - `pressure pauses the queue after the current clip`: `canBake` flips false while a bake is in flight → its reply is still stored, no next post; `canBake` true + next `idle` → resumes.
  - `px = round(max(width, height) * dpr)`.
- [ ] **Step 2: Run** `pnpm vitest run tests/web/bake-queue.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `lib/sprites/bake-queue.ts`. Parse replies with `WorkerReply.safeParse`.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(reactions): sprite bake queue, one clip at a time in its own worker`

---

### Task 5: css-sprite renderer

**Files:**
- Modify: `src/shared/reaction-config.ts` (`'css-sprite'` in `RENDERER_KINDS`; not a `REACTION_RENDERER` choice: the factory has no maker for it, so a config naming it gets the existing unknown-kind fallback)
- Create: `lib/engines/css-sprite-renderer.ts`
- Test: `tests/component/css-sprite-renderer.test.tsx`

**Interfaces:**
- Consumes: `PlayBook`, `Running`, `PlayContext` (`lib/core/play-book.ts`); `SpriteStore`, `spriteKey` (Task 2)
- Produces:
  ```ts
  export const MAX_LIVE_SHEETS = 8;
  export class CssSpriteRenderer extends PlayBook {
    readonly kind = 'css-sprite';
    constructor(opts: RendererOptions & { store: SpriteStore; createUrl?(b: Blob): string; revokeUrl?(u: string): void });
    /** Sync check for the switch: the sheet is indexed and one more live sheet is allowed. */
    canPlay(r: PlayRequest): boolean;
  }
  ```
  `play(r)` returns `null` when `!canPlay(r)`. `start()` builds:
  `host > div.box (w×h CSS px, overflow:hidden, contain:strict, data-renderer="css-sprite") > div.rows > img.sheet`.
  Sheet `<img>` width = `columns * w`, height = `rows * h` CSS px, `will-change: transform`. `div.rows` animates `translateY(0 → -rows*h px)` with `steps(rows)` over `frames / fps` s (padded: `rows*columns / fps`); `img` animates `translateX(0 → -columns*w px)` with `steps(columns)` over `duration / rows`, `rows` iterations (`infinite` both when `r.loop`). `await img.decode()` before the animations start; `get()` returning `undefined` → `ctx.failed('sprite-evicted')`. One-shot end: `animationend` on `div.rows` → `ctx.ended({ frames })`. Pause/resume: `animation-play-state` on both. Stop: remove the box and revoke the object URL.

- [ ] **Step 1: Write failing tests** (jsdom; fake store with one indexed key; stub `HTMLImageElement.prototype.decode` to resolve):
  - `builds the box and only animates transform`: after `play`, `[data-renderer="css-sprite"]` exists with width/height = request; computed `animation-name`s exist on `.rows` and `.sheet`; their keyframes use `transform` only (assert the generated keyframes text contains `transform` and not `background-position`/`left`/`top`).
  - `ends on animationend for a one-shot clip`: dispatch `animationend` on `.rows` → `done` resolves `{ outcome: 'ended', frames: manifest.frames }`, box removed, URL revoked.
  - `pause and resume set animation-play-state`.
  - `refuses a play whose sheet is not indexed` → `null`.
  - `refuses a ninth live sheet`: 8 running plays with 8 distinct keys → the 9th `play` returns `null`; a play on an already-live key is still allowed.
  - `evicted sheet fails the play`: `store.get` resolves `undefined` → outcome `failed`.
- [ ] **Step 2: Run** `pnpm vitest run tests/component/css-sprite-renderer.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement** the renderer; inject the keyframes once per (rows, columns, w, h) as a `<style>` in `document.head`.
- [ ] **Step 4: Run** — Expected: PASS; `pnpm test`, `pnpm typecheck` (only the errors already on main).
- [ ] **Step 5: Commit** `feat(reactions): css-sprite renderer, compositor-only transform steps`

---

### Task 6: Switch renderer and page wiring

**Files:**
- Create: `lib/engines/sprite-switch-renderer.ts`
- Modify: `lib/page-wiring.ts` (`pageRenderer` wraps raw in the switch when `powerLadder && powerSprites` and a store opened; `setPageRenderMode` forwards to it)
- Modify: `src/renderer/main.tsx`, `src/renderer/web/main.tsx` (open the store with `globalCaches()`, give the page wiring the store and a bake queue whose worker is `startAnimationWorker`, `idle` = `requestIdleCallback`, `canBake` = `pageRenderMode(factory) === 'thorvg' && document.visibilityState === 'visible'`)
- Modify: `lib/engines/thorvg-worker-renderer.ts` (export `startAnimationWorker`)
- Test: `tests/component/sprite-switch-renderer.test.tsx`

**Interfaces:**
- Consumes: `CssSpriteRenderer.canPlay` (Task 5), `BakeQueue.want` (Task 4), `spriteKey`/`SpriteStore` (Task 2), `RenderMode` (Task 1)
- Produces:
  ```ts
  export class SpriteSwitchRenderer implements ReactionRenderer {
    constructor(opts: { thorvg: ReactionRenderer; sprite: CssSpriteRenderer; store: SpriteStore; queue: BakeQueue; dpr: () => number });
    setMode(mode: RenderMode): void;
    // kind/readsParts = thorvg's; play: mode 'sprite' && sprite.canPlay(r) → sprite.play(r), else thorvg.play(r);
    // every play whose key is not stored → queue.want({ ...r, dpr }); limit/warm/dispose → both (warm: thorvg only); stats = sums
  }
  export function setPageSpriteDeps(factory: ReactionRendererFactory, deps: { store: SpriteStore; queue: BakeQueue }): void; // page-wiring.ts
  ```
  A sprite play whose `done` settles `failed` with reason `sprite-evicted` is not retried on ThorVG for that request (the still shows; a play is cosmetic); the key is queued again.

- [ ] **Step 1: Write failing tests** (fake thorvg renderer, fake sprite renderer with `canPlay`, fake store/queue):
  - `thorvg mode always plays thorvg` even when baked.
  - `sprite mode plays sprite when baked, thorvg when not`, and the unbaked play calls `queue.want` once with `dpr`.
  - `a running play keeps its renderer when the mode flips`: start on thorvg, `setMode('sprite')` → the first handle's `stop` not called; next play goes to sprite.
  - `an evicted sheet falls back to ThorVG and is queued again`: store `has` true, fake sprite `canPlay` false after `get` dropped it → thorvg plays, `queue.want` called.
  - `limit reaches both renderers`.
  - page-wiring: `without a store every play is ThorVG` — `pageRenderer` with `powerSprites: true` but no `setPageSpriteDeps` returns the unwrapped chain (raw renderer is thorvg); `powerLadder: false` → unwrapped even with deps.
- [ ] **Step 2: Run** `pnpm vitest run tests/component/sprite-switch-renderer.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement** the switch and wiring. `anim.start` must report the kind that actually played: the switch returns the inner handle and `withBenchLog`/`withObservation` read `kind` per play — if they read `renderer.kind` once, add an optional `kindOf?(handle)` to the switch and use it there.
- [ ] **Step 4: Run** — Expected: PASS; `set -o pipefail; pnpm test 2>&1 | tail -5`; `pnpm typecheck`.
- [ ] **Step 5: Commit** `feat(reactions): switch new plays to css-sprite while the CPU is under pressure`

---

### Task 7: Live e2e on the desktop app

**Files:**
- Create: `tests/e2e/reaction/live-sprite.spec.ts`
- Modify: `package.json` (`"test:live:sprite": "pnpm assets:lottie && OKR_CLIENT=desktop bash scripts/test-live.sh ui tests/e2e/reaction/live-sprite.spec.ts"`)
- Modify: `src/renderer/main.tsx` (`<html data-reaction-sprites>` = `store.size` after each put, for the spec to wait on)

**Interfaces:**
- Consumes: everything above; helpers from `tests/e2e/reaction/live.ts` and the patterns of `live-power.spec.ts` (focus window, `openBar`, `chipOf`).
- Env for the run: `REACTION_POWER_LADDER=1 REACTION_POWER_SPRITES=1 REACTION_POWER_CPU_HOLD_MS=500 REACTION_POWER_UP_MS=3000 REACTION_BENCH=1`.

- [ ] **Step 1: Write the spec** (one test, steps as in live-power.spec.ts):
  1. full: I tap a react on my message twice (first play is ThorVG, its miss queues the bake) → wait until `data-reaction-sprites` ≥ 1 (≤ 30 s).
  2. CDP: `const cdp = await page.context().newCDPSession(page)`; `Emulation.setPressureSourceOverrideEnabled { enabled: true, source: 'cpu' }`; `Emulation.setPressureStateOverride { source: 'cpu', state: 'critical' }` → wait `data-reaction-render === 'sprite'`.
  3. Tap the same react → `[data-renderer="css-sprite"]` appears in that pill.
  4. Freeze: start a long-press play, then `page.evaluate` a 1.5 s busy loop without awaiting it, take two element screenshots of the box 200 ms apart from Playwright → buffers differ.
  5. Heat check: emit `thermal-state-change` `critical` with CPU `nominal` → after `UP_MS` + check slack `data-reaction-render === 'thorvg'`, a new tap has no `[data-renderer="css-sprite"]`.
- [ ] **Step 2: Run** `cd frontend && pnpm test:live:sprite` — Expected: 1 passed. If step 4's screenshots cannot be taken while the main thread is busy, replace it with a CDP `Page.captureScreenshot` from the same session and note it in the commit.
- [ ] **Step 3: Run** `pnpm test:live:power` — Expected: still passes (unchanged behaviour with sprites on).
- [ ] **Step 4: Commit** `test(reactions): live desktop e2e, sprites take over under CPU pressure and keep moving while frozen`

---

## Notes for the executor

- One stacked draft PR per task, each based on the previous branch (`feat/react-css-sprite` holds the spec + plan and is the base of Task 1). Check `gh pr list --head <branch>` first; read the real PR number from `gh pr create` before writing "Depends on #N".
- Clean build before the live e2e: `rm -rf .vite out .run`.
