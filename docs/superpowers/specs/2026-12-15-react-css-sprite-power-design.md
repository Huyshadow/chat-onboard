# Reactions keep moving under CPU pressure: css-sprite + power ladder switch

Date: 2026-12-15 · Branch: `feat/react-css-sprite` (from origin/main 2132a133)

## 1. Why

Every reaction frame today is rasterized by ThorVG (WASM) in a worker on the CPU; the GPU only uploads and composites the
result. When the CPU is starved (OS throttling, other apps, the "CPU off" stress button), the worker gets no time and the
animation freezes on its last frame.

A sprite sheet stepped by a CSS `transform` animation needs no JavaScript per frame: the main thread hands the animation
to the compositor once, the compositor thread computes the offset, the GPU draws the already-uploaded texture. It keeps
moving while the main thread and the workers are frozen.

**Goal:** when the power ladder says the CPU is under pressure, new plays use baked sprite sheets on the compositor
instead of ThorVG, so they keep moving.

## 2. Goals, non-goals, anti-goals

Goals
- New `css-sprite` renderer: sheet in a clipped box, frames stepped by `transform` + `steps()`, no per-frame JS.
- Sheets baked **on the device** from the downloaded Lottie parts, once per clip and size, cached locally.
- **CPU only.** The renderer for each new play follows the CPU signals alone; heat, battery, memory, Low Power Mode and
  OOM never pick sprites:

  | CPU signals (`cpu` pressure, OS `speedLimit`) | Renderer for new plays | Limits |
  |---|---|---|
  | fine | ThorVG (unchanged) | whatever the ladder's level allows today |
  | under pressure (would ask for reduced or minimal) | css-sprite if the sheet is baked, else ThorVG | whatever the ladder's level allows today |

  The ladder's levels and limits are untouched: if heat or memory also drops the level to minimal, received taps still
  show stills; the plays that are allowed run as sprites while the CPU is under pressure.

Non-goals
- No change to ThorVG, the worker player or the full level. The 50 fps KR at full stays as is.
- No server, pack format or asset-sync change; sheets are never downloaded.
- No lifting of the ladder's limits (counts stay what each level allows today).
- Heat, battery, memory, Low Power Mode and OOM keep today's behaviour exactly.
- A running play never switches renderer; only plays that start after a mode change.
- No new "worker tick gap" signal for faster detection (discussed, left out for now).

Anti-goals (a failure even if it works)
- Baking while the CPU is under pressure (it would make the pressure worse exactly when sprites are needed).
- Bigger downloads or a bigger app bundle.
- Any change in behaviour when `REACTION_POWER_LADDER` is off (the default).

## 3. Constraints (from the code on main)

- Ladder: `lib/reaction-anim/core/power-ladder.ts`. `targetLevel()` takes the worst level of all signals; the level drops
  at once and climbs one step per `REACTION_POWER_UP_MS` (60 s). A change only affects plays that start after it.
- CPU signals: page `PressureObserver('cpu')` (`page-power.ts`, worse state counts after `REACTION_POWER_CPU_HOLD_MS`
  = 10 s, focused window only) and main-process `powerMonitor` `speed-limit-change` (`speedLimit`).
- Limits reach the renderer through `setPagePowerLimits` → `renderer.limit()` (`page-wiring.ts`); the page renderer is
  made once per factory in `pageRenderer()`.
- Worker player (`workers/lottie-player.ts`) already renders all frames of a loaded clip for cached-blit (`frames`
  message, `transferToImageBitmap`).
- Existing sprite pieces: `scripts/bake-sprites.mjs` (build-time bake for the bench) and `engines/js-sprite-renderer.ts`
  with `SpriteManifest { frames, fps, columns, cell }` (it steps `background-position` from a main-thread rAF, so it
  freezes too; it is a reference, not reused at run time).
- Parts live in Cache Storage `chat-react-parts` keyed by sha256 on web (`shared/react-part-cache.ts`); desktop serves
  `r/<sha256>` from disk through the media protocol.
- Clip files: `hover | center | around | effect | activate` (`.json`). Long press = `effect` under `activate`, 112 CSS px.

## 4. Approaches considered

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| **1** | **A switch renderer in front of ThorVG and css-sprite; picks per play from the ladder's mode and whether the sheet is baked. Background bake only at full + idle.** | Running plays and workers untouched; a clip without a sheet just plays as today | **Picked** |
| 2 | Swap the factory's whole renderer on a level change | Restarts/drains workers, has to handle running plays | Rejected |
| 3 | Bake lazily when a reduced play first needs a sheet | No wasted bakes, but bakes exactly under pressure | Rejected (anti-goal) |

Sheet source: **bake on device** (picked) over shipping sheets in packs (+~21 MB downloads, server change) or bundling
only the bar's 6 + effect (partial coverage).

Level behaviour: first "sprites at reduced, minimal stays stills", then "CPU-caused minimal also uses sprites"; settled
on **CPU only**: the renderer follows the CPU signals alone, independent of the level, so no cause bookkeeping in the ladder
and no behaviour change for heat, battery or memory.

## 5. Design

### 5.1 Render mode from the CPU signals

The page derives a **render mode** next to the level, from the CPU signals only:

- `sprite` when the CPU signals alone would ask for reduced or minimal (`cpu` serious/critical, `speedLimit` < 100)
  *(my call: the OS speed limit is the CPU being throttled, so it counts; `thermal` is heat and does not)*;
- `thorvg` otherwise.

It uses the same timing as the ladder: a worse CPU state counts after `REACTION_POWER_CPU_HOLD_MS`, and the mode goes back
to `thorvg` after `REACTION_POWER_UP_MS` of fine CPU signals *(my call: same hysteresis, so it does not flip-flop)*. The
page hands it to the switch renderer next to the limits (`setPagePowerLimits` grows a `mode`, or a sibling setter).
`targetLevel()` and the limits do not change.

### 5.2 Switch renderer

A `ReactionRenderer` made in `pageRenderer()` only when the ladder is on, wrapping the existing raw renderer (ThorVG) and a
`CssSpriteRenderer`:

- `play(r)`: mode `sprite` **and** the sheet for `(part sha256, clip file, width, height, dpr)` is in the sheet index →
  css-sprite; otherwise ThorVG.
- `limit()` goes to both; the decorators above it (bench log, interact stop, observation) stay as they are, so
  `anim.start`/`anim.end` keep working and must carry the renderer kind that actually played.
- Off when `REACTION_POWER_LADDER=0`: `pageRenderer()` builds exactly what it builds today.
- *(My call)* `REACTION_POWER_SPRITES=0|1`, default 1, turns only the sprite switch off with the ladder still on (for A/B
  benches).

### 5.3 css-sprite renderer

- Host: a box of `width × height` CSS px, `overflow: hidden`, `contain: strict`.
- Sheet: a decoded `<img>` (`await img.decode()` before the animation starts) of the whole sheet, scaled so one cell =
  the box, `will-change: transform`.
- Stepping on a grid: outer wrapper `translateY` with `steps(rows)` over the clip duration; inner `translateX` with
  `steps(columns)` over `duration / rows`, `rows` iterations. Only `transform` is animated (no `background-position`,
  no `left/top`), so the compositor runs it.
- Loop clips (`hover`) loop with `infinite`; one-shot clips end on `animationend` of the outer wrapper (late is
  harmless; the last frame stays because the grid's padding cells repeat it).
- At most 8 sheets decoded at once *(my call)*; a play that would need a 9th uses ThorVG.
- Pause/resume: `animation-play-state`. Stop/drop: remove the box.
- Reports the same events and counters as other renderers (frames = the manifest's frame count).

### 5.4 Bake job

- Runs in **one dedicated bake worker** (same `reaction-lottie.worker.ts` code, its own instance, outside the play pool, so
  `addWorkers`/`maxLoaded` and plays are untouched). It starts when the queue has work and stops when the queue is empty
  *(my call: a bake in a play worker would stall plays queued behind it)*. New worker message
  `sprite { src | sha256, file, width, height, dpr }`:
  load the clip (same cache as plays), draw every frame into one `OffscreenCanvas` grid, `convertToBlob({ type:
  'image/webp' })`, reply `{ blob, manifest }` with `manifest = { frames, fps, columns, rows, cell }`.
- Grid: `columns × rows` full; empty trailing cells repeat the last frame. Sheet capped at 2048 px per side (16 MB decoded at most; a 112 px long-press clip at dpr 2 with ~60 frames is ~1800 px); a clip that
  does not fit is not baked and keeps playing on ThorVG *(my call)*.
- Store: Cache Storage `chat-react-sprites`, key `<sha256>-<file>-<w>x<h>@<dpr>`, sheet blob + manifest JSON *(my call;
  builder confirms the desktop renderer has Cache Storage like the web page — part-reader already relies on it; if not,
  store beside the parts through the media protocol)*. An in-memory index of baked keys is loaded at page start.
- Source and key for **bundled** parts (`localPath = bundled:<key>/<part>`, the builtin reacts): they carry the server's
  sha256 in the catalogue record, so the key is the same `<sha256>-…`; the bake reads the bundled URL instead of the part
  cache *(my call)*.
- Sizes: recorded, not constants. The first request for `(file, width, height, dpr)` that misses the index adds that size
  to the bake queue; until it is baked the play uses ThorVG. A dpr change (window moved to another display) simply misses
  and gets baked later *(my call)*.
- Only when `REACTION_POWER_LADDER=1` **and** `REACTION_POWER_SPRITES=1`: with either off, nothing is baked or stored.
- When: a play that finds no sheet queues its clip and size (any level); the queue bakes one clip at a time, only while the render mode is
  **thorvg** (CPU fine), the page is visible, and in idle time (`requestIdleCallback`). Mode `sprite` stops the queue after the
  current clip. Never blocks a play.
- Eviction: the store keeps the newest 200 sheets; a key includes the clip's `src`, so a new part revision bakes a new sheet and the old one ages out.

### 5.5 Driving CPU pressure in tests

DevTools CPU throttling is invisible to `PressureObserver` (it reads the real machine), so it never moves the ladder.
CPU pressure is emulated instead, with no new app code:
- by hand: DevTools → Sensors → **CPU pressure** (Nominal / Fair / Serious / Critical), paired with the CPU throttle;
- in e2e: CDP `Emulation.setPressureSourceOverrideEnabled { enabled: true, source: 'cpu' }` then
  `Emulation.setPressureStateOverride { source: 'cpu', state: 'serious' | 'critical' }` (experimental CDP domain;
  Playwright `newCDPSession`). The page's `REACTION_POWER_CPU_HOLD_MS` hold still applies; e2e sets it low.

Heat, battery and memory are faked in the main process as `pnpm test:live:power` already does. No forced-level env key.

### 5.6 Testing

- Unit: cause/mode derivation (every signal combination in the table of §2), switch picks (mode × baked), css-sprite
  DOM/animation setup and end, bake grid maths and padding, bake queue gating (full + idle + visible only).
- Live e2e (REACTION_BENCH=1 desktop build, ladder on): bake completes at full; "CPU off" button → level reduced/minimal
  from CPU → new taps play as css-sprite (DOM check); with "Freeze main thread" during a sprite play, two screenshots of the
  pill ~200 ms apart differ (still moving). Heat faked to serious → stills as today.
- Existing KRs and `pnpm test:live:power` still pass unchanged.

## 6. Left to the builder

- Exact module names and where the cause flag lives (return shape of `targetLevel` vs a sibling function).
- How the request sizes are collected for baking (constants vs recording the first requested size per clip).
- WebP quality and whether to store manifest inside the cache entry headers or as a second entry.
- Screenshot method for the "still moving while frozen" check.
