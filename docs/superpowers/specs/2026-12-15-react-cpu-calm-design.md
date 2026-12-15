# Power ladder: page jank signal and hover clips off

Date: 2026-12-15 · Branch: `feat/react-cpu-calm` (from origin/main 2132a133) · Size: small change (1 PR)

## Why

ThorVG draws every reaction frame on the CPU. When the CPU is short, plays stutter and add to the load. Two gaps in the
power ladder (#325):

1. It only sees **machine** CPU pressure (`PressureObserver` reads the real CPU). A page that is slow for any other reason,
   including DevTools CPU throttling (4x, 20x), never lowers the level.
2. Below full it cuts how many plays run, but the decorative picker hover clips keep playing.

## What changes

### 1. New signal: `jank` (measured in the page)

- `PerformanceObserver({ type: 'long-animation-frame', buffered: false })`; each entry adds its whole `duration` (a frame over 50 ms; `blockingDuration` alone undercounts: checked 15 Dec, a 6 ms task at 20x throttle is a 69 ms frame but only 19 ms of `blockingDuration`).
- Every 5 s window: `blocked % = sum(long frame duration) / window`.
- `blocked % ≥ REACTION_POWER_JANK_SERIOUS_PCT` (default 30) → `serious` → **reduced**;
  `≥ REACTION_POWER_JANK_CRITICAL_PCT` (default 60) → `critical` → **minimal**; below → `nominal`.
- Same hold as the CPU pressure: a worse state counts after `REACTION_POWER_CPU_HOLD_MS` (10 s); a better one at once
  (the level still climbs one step per `REACTION_POWER_UP_MS`).
- New optional field `jank` in `PowerSignals` (page-only, like `cpu`); shown in `data-reaction-power-why` and `anim.power`.
- No observer support → no `jank` field; nothing else changes.

### 2. New level limit: `hover`

| Level | Picker hover clip (`hover.json`: bar/panel hover, panel open intro) | My tap / long press | Received taps |
|---|---|---|---|
| full | plays | plays | as today |
| reduced | **still icon** | plays once, as today | as today |
| minimal | **still icon** | plays once, as today | as today (stills) |

- `PowerLimits.hover: boolean` (full true, reduced/minimal false), passed to the renderer through `RenderLimits`.
- When a level with `hover: false` starts, hover plays already running stop at once.
- Note: on battery alone the default level is reduced (`REACTION_POWER_ON_BATTERY=reduced`), so hover is off on battery;
  `=full` keeps it.

Everything stays behind `REACTION_POWER_LADDER=1` (default 0). Off = exactly today.

## Approaches

| | Approach | Verdict |
|---|---|---|
| A | Compositor sprite sheets baked on the device under CPU pressure | Dropped: 7 tasks, and a truly frozen CPU stops the compositor too |
| B | A separate "calm" mode from CPU signals only, beside the ladder | Dropped: user wants it inside the ladder |
| **C** | **Inside the ladder: a measured `jank` signal + a `hover` limit per level** | **Picked** |

## How (for the builder)

- `src/shared/power-signals.ts`: `jank: z.enum(PRESSURE_STATES).optional()`.
- `src/shared/reaction-config.ts`: `REACTION_POWER_JANK_SERIOUS_PCT` / `_CRITICAL_PCT` (`0..100`, defaults 30 / 60).
- `core/power-ladder.ts`: `targetLevel` maps `jank` like `cpu`; `powerLimits` adds `hover`.
- `page-power.ts`: a jank meter (window 5 s, `PerformanceObserver` injected as a dep like `PressureObserver`), with the
  same hold logic as `cpu` (share it, do not copy it).
- Renderer side: `RenderLimits.hover`; a decorator in `page-wiring.ts`'s chain refuses `hover.json` plays (`null` → still)
  and stops the running ones when `limit({ hover: false })` arrives.
- Tests: unit (jank % → state; hold; `targetLevel` with jank; `powerLimits.hover`); component (decorator refuses hover,
  passes tap/big, stops running hover); live desktop e2e: CDP `Emulation.setCPUThrottlingRate { rate: 20 }` →
  `data-reaction-power` leaves `full` → hovering the bar plays nothing, my tap plays; rate 1 → back to full after the climb.

## Left to the builder

Module names; where the decorator sits in the chain; exact e2e waits.

## Checked 15 Dec (Electron 43.8.1)

- `long-animation-frame` entries and `PressureObserver` exist in a secure page.
- `Emulation.setCPUThrottlingRate { rate: 20 }` (= DevTools CPU throttle) slows the **main thread** (fixed work 6 ms → 69 ms)
  but **not dedicated workers** (5 ms → 4 ms). So DevTools throttling does not slow ThorVG's drawing; it slows the page's own
  work (React, play start, messages). The jank signal sees that, and only while the main thread has work to do (an idle
  page under throttle shows no long frames).
- Real worker starvation is still seen by `PressureObserver` (machine CPU) and the OS speed limit, not by jank.
