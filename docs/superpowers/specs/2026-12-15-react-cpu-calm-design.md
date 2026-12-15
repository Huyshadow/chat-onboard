# Reactions calm down under CPU pressure

Date: 2026-12-15 · Branch: `feat/react-cpu-calm` (from origin/main 2132a133) · Size: small change

## Why

ThorVG draws every reaction frame on the CPU. When the CPU is under pressure, the plays stutter and add to the load.
Rather than finding another way to draw them, draw less: the decorative loops stop, and only what the user does on
purpose still animates.

## What changes

While the **CPU signals** say the CPU is under pressure, the page is in **calm** mode:

| Play | Calm mode |
|---|---|
| Picker hover clip (`hover.json`: hover in the bar/panel, the panel's open intro) | not played: the still icon; a hover play already running is stopped at once |
| My own tap / long press (`tap`, `big`) | plays once, as today |
| Received taps | unchanged: whatever the power ladder's level allows today |

- CPU signals = page `PressureObserver('cpu')` (`serious`/`critical`) and the OS `speedLimit` (< 100). Heat, battery,
  memory, Low Power Mode and OOM do not turn calm mode on (they keep the ladder's behaviour as today).
- Timing as the ladder: a worse CPU state counts after `REACTION_POWER_CPU_HOLD_MS` (10 s); calm ends after
  `REACTION_POWER_UP_MS` (60 s) of fine CPU signals.
- Only with `REACTION_POWER_LADDER=1` and the new `REACTION_POWER_CALM=0|1` (default 1). Off = exactly today.
- `<html data-reaction-calm="1|0">` and an `anim.calm { on }` observe event, for the e2e and Grafana.

## Approaches

| | Approach | Verdict |
|---|---|---|
| A | Compositor sprite sheets baked on the device, used while the CPU is under pressure | Dropped: 7 tasks (bake worker, store, renderer, switch), and a truly frozen CPU stops the compositor too |
| B | Cut how many plays run (the ladder's levels, already on main) | Kept as is, but it does not stop the decorative loops |
| **C** | **Calm mode: no hover clips while the CPU is under pressure, my own taps still play once** | **Picked**: one decorator, the still icon path already exists |

## How (for the builder)

- `page-power.ts`: a second `createPowerLadder` fed `targetLevel(cpuSignals(signals), c)`; calm = that ladder below full.
  The interval keeps checking while either ladder is below its target.
- `cpuSignals(s)` in `core/power-ladder.ts`: only `cpu` and `speedLimit`.
- A renderer decorator in `page-wiring.ts`'s chain (`withCalm`): calm → `play()` of `hover.json` returns `null`; on calm
  turning on, it stops the hover handles it holds. Everything else passes through. `setPageCalm(factory, on)` next to
  `setPagePowerLimits`.
- Tests: unit (`cpuSignals`; calm on after the hold, off after the climb; heat alone never calm); component (decorator
  refuses hover, passes tap/big, stops running hover on calm); live desktop e2e: CDP
  `Emulation.setPressureStateOverride { source: 'cpu', state: 'critical' }` → `data-reaction-calm="1"` → hovering the bar
  plays nothing, my tap plays once; `nominal` → back after `UP_MS`.

## Left to the builder

Module names; whether `withCalm` sits under or over `withInteractStop`.
