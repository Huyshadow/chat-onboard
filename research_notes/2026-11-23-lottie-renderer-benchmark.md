# Lottie reaction renderers in Chromium: benchmark method and first results (run 23 Nov 2026)

Notion: https://app.notion.com/p/421c53c1d44c8107b048d4001110f2ea (v2 hub, section 5)

**Short version.** We drew the same Telegram reaction (Red Heart, `effect`) with 8 Lottie renderers in Chrome at 1, 12 and 40 copies. Only ThorVG in Web Workers stayed at 60 fps at every count. Main-thread renderers collapse with many copies: at 40, lottie-web SVG ~5 fps, best main-thread option ~19 fps. First look only: one reaction, one run, known measurement gaps (below).

## Where it lives and how to run it

- Code: `Onboarding_Project/telegram-reactions-dl/lottie-lab/` (`serve.py`, `index.html`, `lab.js`).
- Reactions: `Onboarding_Project/telegram-lottie-v7.4.4/reactions/` (`manifest.json`, `json/<reaction>/<kind>.json`).
- Run `python3 lottie-lab/serve.py` from `telegram-reactions-dl`, open http://127.0.0.1:8000/, press **Run benchmark**, export CSV/JSON. `window.lab.runOne(...)` in DevTools for automation.
- Keep the tab visible; hidden tabs get throttled.

## How it works

Renderers (`lab.js:388`), each must set up N copies and draw a given frame synchronously:

| Group | Renderer | How it draws |
|---|---|---|
| Blink | lottie-web SVG | SVG DOM, painted by Chrome |
| Blink | lottie-web HTML | divs + CSS transforms + small SVGs |
| Canvas | lottie-web Canvas2D | Canvas 2D calls from JS |
| Canvas | ThorVG WASM → Canvas2D | WASM software raster, putImageData |
| Canvas | ThorVG WASM Worker | raster in Web Workers on OffscreenCanvas (Telegram web approach) |
| WebGL | ThorVG WebGL | one GL context per copy, capped at 14 |
| WebGL | Skottie (CanvasKit) | Skia Lottie in WASM, one shared GL surface |
| WebGL | ThorVG raster + GL compositor | raster per copy, textures in one GL context |

One test (`runOne`, `lab.js:521`): N cells of 64 px, each copy offset to a different start frame; 30 warm-up frames; 3 s of real-time playback where each rAF computes the 60 fps animation tick and draws only when it changes; each draw timed with `performance.now()`. The worker renderer self-plays and is measured by counting its `frame` events.

Metrics: **anim FPS** (distinct frames drawn per second per copy, 60 = perfect), **skipped** (frames never shown), **main FPS** (rAF rate = page jank), **JS ms avg/p95** (main-thread draw time; excludes Blink style/layout/paint and GPU), init ms, DOM nodes, heap MB. Winner: highest anim FPS rounded to whole fps, ties to lower p95 JS.

## Results

Chrome 157, DPR 2, 8 cores. Red Heart / effect, 64 px, 3 s per test, 24 tests.

| Renderer | ×12 anim / main FPS | ×12 JS ms (avg / p95) | ×40 anim / main FPS | ×40 skipped |
|---|---|---|---|---|
| lottie-web SVG | 19 / 19 | 33 / 61 | 5 / 5 | 91% |
| lottie-web HTML | 11 / 11 | 44 / 73 | 4.5 / 4.5 | 92% |
| lottie-web Canvas2D | 35 / 41 | 24 / 40 | 12 / 12 | 80% |
| ThorVG → Canvas2D | 39 / 47 | 22 / 31 | 15 / 15 | 76% |
| **ThorVG Worker** | **60 / 60** | off main thread | **60 / 60** | **0%** |
| ThorVG WebGL | 45 / 58 | 15 / 24 | 50 / 50 | 16% (only 14 copies) |
| Skottie WebGL | 48 / 59 | 14 / 20 | 19 / 19 | 69% |
| ThorVG + GL compositor | 45 / 50 | 17 / 27 | 19 / 19 | 68% |

<details><summary>All 24 rows (init ms · anim FPS · main FPS · JS avg/p95 · skipped · DOM)</summary>

```
N=1
blink-svg             120 · 52.0 · 60.0 · 3.44/6.00 · 13% · 510
blink-html            111 · 45.1 · 60.0 · 3.49/5.70 · 25% · 566
canvas-lottieweb       78 · 43.7 · 59.7 · 2.74/5.10 · 27% · 2
canvas-thorvg         608 · 54.3 · 60.0 · 2.27/3.70 ·  9% · 2
canvas-thorvg-worker  205 · 60.3 · 60.0 · –         ·  0% · 2   (4 workers)
webgl-thorvg          433 · 44.7 · 60.0 · 1.75/2.50 · 26% · 2
webgl-skottie         132 · 47.4 · 60.0 · 4.18/6.50 · 21% · 2
webgl-composite       211 · 54.4 · 60.0 · 2.50/4.10 ·  9% · 2

N=12
blink-svg            1379 · 19.0 · 19.3 · 33.1/60.8 · 68% · 6120
blink-html           1125 · 11.4 · 11.4 · 43.7/73.0 · 81% · 6792
canvas-lottieweb     1062 · 35.3 · 40.7 · 23.6/39.8 · 41% · 24
canvas-thorvg        1102 · 39.3 · 46.7 · 22.1/30.9 · 34% · 24
canvas-thorvg-worker  257 · 60.3 · 60.1 · –         ·  0% · 24  (4 workers)
webgl-thorvg         1075 · 45.3 · 57.7 · 14.8/24.3 · 24% · 24
webgl-skottie         422 · 48.4 · 59.3 · 14.2/20.0 · 19% · 13
webgl-composite      1170 · 45.3 · 49.7 · 17.2/26.8 · 24% · 13

N=40
blink-svg             844 ·  5.2 ·  5.2 · 114.5/159.0 · 91% · 20400
blink-html           3892 ·  4.5 ·  4.5 · 113.2/169.5 · 92% · 22640
canvas-lottieweb     1809 · 12.2 · 12.2 ·  75.5/127.4 · 80% · 80
canvas-thorvg        4367 · 14.7 · 14.7 ·  62.3/86.7  · 76% · 80
canvas-thorvg-worker  472 · 60.3 · 60.1 · –           ·  0% · 80  (4 workers)
webgl-thorvg         1219 · 50.3 · 50.3 ·  18.1/27.0  · 16% · 54  (capped at 14)
webgl-skottie        1210 · 18.6 · 18.6 ·  53.1/67.3  · 69% · 41
webgl-composite      1120 · 19.2 · 19.2 ·  51.4/63.2  · 68% · 41
```
</details>

## What the numbers say

- Main-thread drawing doesn't scale: 2–4 ms per frame at 1 copy, 50–115 ms at 40, which freezes the whole page.
- SVG/HTML are worst: ~500 DOM nodes per copy, restyled and repainted every frame.
- Off-main-thread drawing is what helps (ThorVG workers). Matches Telegram Desktop (separate lottie thread) and Telegram web (workers).
- WebGL with one context per copy is unusable: its ×40 score is from only 14 copies.

## How far to trust it

1. **Skips at N=1 are a measuring artifact.** Main-thread renderers lost 9–27% of frames at 1 copy while main FPS was 60 and draws took 2–4 ms: flooring the 60 fps tick against vsync timing drops frames. Trust the ×12/×40 rows.
2. **Worker result is a best case.** It counts player frame events, not presented frames. Confirm with a Chrome Performance trace (presented/dropped frames, per `Chromium animation for React chat/benchmark_harness.md`).
3. **One sample.** One reaction, one 3 s run per test, busy laptop. Rerun with the Sample set and ≥3 repeats.

## Next steps

- Rerun with Sample set, longer tests, repeats.
- Verify worker result with a Performance trace.
- Run inside our Electron desktop app.
- Compare with how Zalo PC draws reaction animations before choosing.
