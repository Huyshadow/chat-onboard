# Power ladder: jank signal + hover off — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The power ladder also drops when the page itself is janky (so DevTools CPU throttling trips it), and below full the picker hover clips stay still while my own taps still play once.

**Architecture:** `page-power.ts` gets a jank meter (long animation frames, time in long frames per 5 s window) that feeds a new `jank` signal through the same hold as `cpu`. `powerLimits()` gains `hover`; a renderer decorator in the page chain refuses `hover.json` plays and stops running ones when hover turns off.

**Tech Stack:** TypeScript, Vitest (+ jsdom), Playwright on Electron, CDP.

**Spec:** `docs/superpowers/specs/2026-12-15-react-cpu-calm-design.md`

Paths are relative to `frontend/`; `lib/` = `src/renderer/lib/reaction-anim/`. One PR, one commit per task.

## Global Constraints

- Everything stays behind `REACTION_POWER_LADDER=1` (default 0). Off = exactly today (no observer started, no decorator).
- `jank`: window 5 s; `≥ REACTION_POWER_JANK_SERIOUS_PCT` (default 30, range 0..100) → `serious` → reduced; `≥ REACTION_POWER_JANK_CRITICAL_PCT` (default 60, range 0..100) → `critical` → minimal; else `nominal`.
- A worse `jank` counts only after `REACTION_POWER_CPU_HOLD_MS` (10 s); a better one at once. The hold logic is shared with `cpu`, not copied.
- `hover`: full `true`, reduced `false`, minimal `false`. Only `hover.json` plays are affected; `tap` / `big` and received taps unchanged.
- Never run `git stash`, `git reset --hard` or `git checkout .`. Use `set -o pipefail` when piping test output.

## Review Focus

1. **No Long Animation Frames API** (older engine, jsdom) — no `jank` field, no throw, the ladder works on the other signals. → Task 1 test `no PerformanceObserver support: no jank field`.
2. **One huge frame** (a 3 s block at start) — it counts as 60 % of one window but must not drop the level unless it holds 10 s. → Task 1 test `a single long block shorter than the hold never drops the level`.
3. **Hover play asked again while hover is off** (pointer keeps moving over the bar) — every one returns `null`, nothing queues for later. → Task 2 test `every hover play while off is refused`.
4. **Hover turns back on** — the next hover play plays; nothing replays the ones refused. → Task 2 test `hover on again plays the next hover only`.
5. **A tap in the picker while hover is off** — my tap still plays (it is `tap`, not `hover`). → Task 2 test `tap and big pass while hover is off`.

---

### Task 1: `jank` signal

**Files:**
- Modify: `src/shared/power-signals.ts` (`jank` field), `src/shared/reaction-config.ts` (2 keys + doc block lines)
- Modify: `lib/core/power-ladder.ts` (`targetLevel` maps `jank`)
- Modify: `lib/page-power.ts` (jank meter, shared hold)
- Modify: `lib/browser-power.ts` (pass `PerformanceObserver` when it supports `long-animation-frame`)
- Test: `tests/web/power-ladder.test.ts`, `tests/component/page-power.test.tsx`, `tests/unit/power-signals.test.ts`

**Interfaces:**
- Produces:
  - `PowerSignals.jank?: PressureState` (zod `z.enum(PRESSURE_STATES).optional()`), page-only like `cpu`
  - config `powerJankSeriousPct: number` / `powerJankCriticalPct: number`
  - `export const JANK_WINDOW_MS = 5_000` (page-power.ts)
  - `export function jankState(blockedMs: number, windowMs: number, c: { powerJankSeriousPct: number; powerJankCriticalPct: number }): PressureState`
  - `PagePowerDeps.PerformanceObserver?: new (cb: (list: { getEntries(): { duration: number }[] }) => void) => { observe(o: { type: 'long-animation-frame'; buffered?: boolean }): void; disconnect(): void }`

- [ ] **Step 1: Write failing tests**
  - power-ladder.test.ts: `targetLevel({ jank: 'serious' }, t)` → `'reduced'`; `{ jank: 'critical' }` → `'minimal'`; `{ jank: 'nominal' }` → `'full'`.
  - page-power.test.tsx (fake timers, fake PerformanceObserver that lets the test push entries):
    - `jankState`: `(1500, 5000, {30,60})` → `'serious'`; `(3000, 5000, …)` → `'critical'`; `(1499, 5000, …)` → `'nominal'`.
    - `jank held 10 s drops to reduced`: push long frames totalling 2 000 ms of `duration` every 5 s window → level `full` at 9 s, `reduced` after 10 s; `anim.power` signals include `jank: 'serious'`.
    - `a single long block shorter than the hold never drops the level`: one 3 000 ms frame, then nothing → level stays `full` through 30 s.
    - `relief counts at once`: after `reduced`, a window with 0 ms → `jank: 'nominal'` at once (level then climbs per `powerUpMs`).
    - `no PerformanceObserver support: no jank field`: deps without it → no throw, signals never carry `jank`.
  - power-signals.test.ts / config test: `jank` accepts the four states; `REACTION_POWER_JANK_SERIOUS_PCT=40` → 40, `=101` → default 30 with a warn.
- [ ] **Step 2: Run** `pnpm vitest run tests/web/power-ladder.test.ts tests/component/page-power.test.tsx tests/unit/power-signals.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** In `page-power.ts`, lift the existing `cpu` hold (`seen`/`cpuWait`/`count`) into one local helper `held(onCount: (s: PressureState) => void)` returning `push(state)` and `dispose()`; use it for `cpu` and `jank`. The meter sums each entry's `duration` from the observer and, every `JANK_WINDOW_MS` (via `deps.setInterval`), pushes `jankState(sum, JANK_WINDOW_MS, c)` and resets the sum. `check()` merges `jank` into the signals like `cpu`. Stop disconnects the observer and clears the interval. `browserPower()` adds `PerformanceObserver` only when `PerformanceObserver.supportedEntryTypes?.includes('long-animation-frame')`.
- [ ] **Step 4: Run** the same command — Expected: PASS. Then `set -o pipefail; pnpm test 2>&1 | tail -5` — all pass.
- [ ] **Step 5: Commit** `feat(reactions): power ladder reads page jank (long animation frames)`

---

### Task 2: `hover` limit

**Files:**
- Modify: `lib/core/power-ladder.ts` (`PowerLimits.hover`)
- Create: `lib/decorators/hover-limit-renderer.ts`
- Modify: `lib/page-wiring.ts` (wrap in the chain when `config.powerLadder`; `setPagePowerLimits` forwards `limits.hover`)
- Test: `tests/web/power-ladder.test.ts`, `tests/component/hover-limit-renderer.test.tsx`, `tests/component/page-power.test.tsx`

**Interfaces:**
- Consumes: `PowerLimits` (power-ladder.ts), `ReactionRenderer`, `PlayRequest`, `PlayHandle` (`lib/core/renderer.ts`)
- Produces:
  - `PowerLimits.hover: boolean`
  - `export interface HoverLimit extends ReactionRenderer { setHover(on: boolean): void }`
  - `export function withHoverLimit(inner: ReactionRenderer): HoverLimit` — passes everything through (kind, readsParts, warm, stats, limit, dispose); `play(r)` with `r.file === 'hover.json'` while off → `null`; `setHover(false)` stops every running hover handle it holds. Starts `on`.

- [ ] **Step 1: Write failing tests**
  - power-ladder.test.ts: `powerLimits('full', c).hover === true`; `'reduced'` → `false`; `'minimal'` → `false`.
  - hover-limit-renderer.test.tsx (fake inner returning handles with a `stop` spy):
    - `hover plays while on`.
    - `setHover(false) stops running hover plays` — a running `hover.json` handle's `stop` called once; a running `center.json` handle's `stop` not called.
    - `every hover play while off is refused` — three `play({ file: 'hover.json' })` → three `null`, inner `play` never called.
    - `tap and big pass while hover is off` — `center.json`, `around.json`, `activate.json`, `effect.json` reach inner.
    - `hover on again plays the next hover only` — after `setHover(true)`, one `play` → inner called once.
  - page-power.test.tsx: `reduced reaches the page renderer as hover off` — machine signal `{ thermal: 'fair' }` → a `hover.json` play on `pageRenderer(factory, undefined)` returns `null`; `REACTION_POWER_LADDER=0` → it plays.
- [ ] **Step 2: Run** `pnpm vitest run tests/web/power-ladder.test.ts tests/component/hover-limit-renderer.test.tsx tests/component/page-power.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement** the decorator (same shape as `withInteractStop`; forget a handle when its `done` settles). In `pageRenderer()` wrap `raw` with `withHoverLimit` only when `factory.config.powerLadder`, keep it in a `WeakMap` beside `pageRaw`, and apply the stored limits' `hover` on creation; `setPagePowerLimits` calls `setHover(limits.hover)`.
- [ ] **Step 4: Run** — Expected: PASS; `set -o pipefail; pnpm test 2>&1 | tail -5`; `pnpm typecheck` (only the errors already on main).
- [ ] **Step 5: Commit** `feat(reactions): picker hover clips stay still below full`

---

### Task 3: Live desktop e2e

**Files:**
- Create: `tests/e2e/reaction/live-jank.spec.ts`
- Modify: `package.json` (`"test:live:jank": "pnpm assets:lottie && OKR_CLIENT=desktop bash scripts/test-live.sh ui tests/e2e/reaction/live-jank.spec.ts"`)

**Interfaces:**
- Consumes: `live.ts` helpers (`openLiveDevice`, `openBar`, `barItem`, `messageWith`), `installPlayLog` / `readPlayLog` from `live-o2o.ts` (host events carry `clip`), `focusWindow` pattern from `live-power.spec.ts`.
- Env: `REACTION_POWER_LADDER=1 REACTION_POWER_ON_BATTERY=full REACTION_POWER_CPU_HOLD_MS=2000 REACTION_POWER_UP_MS=3000`.

- [ ] **Step 1: Write the spec** (one test):
  1. full: wait `data-reaction-power === 'full'` (≤ 60 s, print `data-reaction-power-why` if not). Open the bar on my message, hover one item → the play log has a `host` with `clip === 'hover'`.
  2. `const cdp = await page.context().newCDPSession(page); await cdp.send('Emulation.setCPUThrottlingRate', { rate: 20 })`; keep the page busy enough to produce long frames (open/close the bar in a loop) → wait `data-reaction-power` ≠ `'full'` and `data-reaction-power-why` contains `"jank"` (≤ 30 s).
  3. Clear the log; hover bar items for 3 s → no `host` with `clip === 'hover'`. Tap a react → a `host` with `clip` of the tap appears.
  4. `rate: 1` → wait `data-reaction-power === 'full'` (≤ 2 × (UP_MS + 5 s) + 5 s); hover → a `hover` host again.
- [ ] **Step 2: Run** `rm -rf .vite out .run && cd frontend && pnpm test:live:jank` — Expected: 1 passed. If step 2 never produces long frames under 20x, raise the busy loop (not the thresholds) and say so in the commit.
- [ ] **Step 3: Run** `pnpm test:live:power` — Expected: still passes.
- [ ] **Step 4: Commit** `test(reactions): live e2e, DevTools CPU throttle drops the ladder and hover goes still`

---

## Notes for the executor

- After Task 3: push `feat/react-cpu-calm`, `gh pr list --head feat/react-cpu-calm` first, then one draft PR to `main`.
- Spec deviation (builder's call): `hover` travels by `setHover()` on the decorator, not inside `RenderLimits`, so no renderer interface changes.
