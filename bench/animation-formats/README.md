# Reaction animation format benchmark

Measures what GIF, SVG (CSS keyframes), Lottie (svg and canvas renderers, plus canvas in a
Web Worker), Rive and video
(WebM VP9 with alpha, and MP4 H.264 on white) cost when they play **the same** reaction
animation, in three chat situations. It is a standalone Vite page, outside the React app, so
React overhead does not skew the numbers.

## Quick start

```sh
cd bench/animation-formats
npm install
npm run assets   # (re)generate assets/reaction.{json,svg,gif,webm,mp4}
npm run dev      # http://localhost:5188, plus a LAN URL for phones
npm run bench    # headless: normal + 4x CPU throttle → results/*.json + results/*-summary.md
```

`npm run bench -- --rounds 1 --formats gif,lottie-svg --scenarios grid` runs a subset.
`--bundled` uses Playwright's Chromium instead of installed Google Chrome. The bundled build has
no H.264, so MP4 gets skipped.

## Assets

`scripts/timeline.mjs` defines the animation once: a 2 s loop where the heart scales
1.0 → 1.25 → 0.92 → 1.0 with a ±6° wobble, and 8 particles burst out and fade. All formats
are generated from it by `scripts/generate-assets.mjs`, which needs Node only (`@napi-rs/canvas`,
`gifenc`, `ffmpeg-static`):

| File | What |
|---|---|
| `reaction.json` | Lottie, 60 fps, hand-built shape layers |
| `reaction.svg` | CSS `@keyframes` inside the SVG, so it animates inside `<img>` |
| `reaction.gif` | 25 fps, 1-bit transparency (expect jaggy edges) |
| `reaction.webp` | Animated WebP, 25 fps, lossy with alpha (`libwebp_anim`, quality 80) |
| `reaction.apng` | APNG, 25 fps, lossless full alpha |
| `reaction.avif` | Animated AVIF, 25 fps, AV1 colour + AV1 alpha stream (`libaom-av1`, crf 32) |
| `reaction-sprite.png` | Sprite sheet: 50 frames side by side, played by CSS `steps(50, jump-none)` |
| `reaction.lottie` | dotLottie v2 zip (`manifest.json` + `a/reaction.json`), played by `@lottiefiles/dotlottie-web` (ThorVG wasm) |
| `reaction.tgs` | Telegram sticker: gzipped Lottie with `"tgs": 1` (kept at 128 px, real stickers are 512 px) |
| `reaction.webm` | VP9 `yuva420p` (alpha) |
| `reaction.mp4` | H.264 on white (Safari fallback) |
| `reaction.riv` | Written directly in the `.riv` binary format (artboard, shapes, one linear animation with cubic easing), without the Rive editor. It is a simple vector file. A designer export with state machines or bones will cost more, so replace it (same path, or the file picker) when you have one. |

On the page, each asset has a file picker, so you can swap in the designer's real exports
without touching the repo.

Code-only rows need no file: **CSS keyframes** puts inline `<svg>` in the page with one shared
stylesheet, and **Web Animations API** animates the same inline SVG with `element.animate()`.
Their first frame is measured as the first paint after mount.

## Scenarios

| Id | What it simulates |
|---|---|
| `grid-N` | N instances mounted at once (N = 1, 10, 50, 100): reaction picker, long list |
| `churn` | A new instance every 100 ms that plays once and is unmounted after 1 s, for 5 s: fast tapping |
| `scroll` | 200 rows × 3 reactions (600 instances) in a container that auto-scrolls for 5 s: chat history |

Each run goes: mount → 1 s warm-up → 5 s measure → full cleanup (`destroy()`, `cleanup()`,
video `src` released, blob URLs revoked) → 500 ms cool-down. Rounds are interleaved
(round → scenario → format), and the table shows the median per metric.

## Metrics

| Metric | How |
|---|---|
| File size | Raw bytes + gzip via `CompressionStream` (the headless summary also lists runtime library sizes) |
| TTFF p50/p95 | Mount → `img.decode()` (GIF/SVG), `DOMLoaded` (Lottie), `onLoad` (Rive), `requestVideoFrameCallback` (video). 3 s timeout, counted as "timeouts". |
| FPS / p95 frame / % > 25 ms | `requestAnimationFrame` deltas during the measure window |
| Anim FPS (sampled) | Lottie only: `enterFrame` count of the first instance of the run, per second. All Lottie instances share one render loop (main thread or worker), so this is the loop's own frame rate. |
| Long tasks | `PerformanceObserver('longtask')` from mount until the measure window ends, so mount and parse cost is included |
| JS heap Δ | `performance.memory.usedJSHeapSize` after measure minus before mount. Chrome only, **approximate** (the headless runner passes `--enable-precise-memory-info` and calls `gc()` first). |

## Lottie in a Web Worker

`Lottie worker` uses lottie-web's official `lottie_canvas_worker` build: one shared worker
renders every animation into a transferred `OffscreenCanvas`, and the main thread only keeps
proxies. Main-thread FPS then shows how much the worker frees the UI, and **Anim FPS** shows
whether the worker itself keeps up. Both matter: the UI can be smooth while the reactions stutter.
It needs OffscreenCanvas 2D (Chrome 69+, Safari 17+). Without it the row is skipped, because
the build would fall back to replaying canvas commands on the main thread.
Rive has no worker mode in `@rive-app/canvas`, so it isn't included here.

Two caveats for the worker row:
- **Heap Δ is main-thread only.** `performance.memory` does not include the worker's heap, so the
  low number there is not the whole cost. Check the worker in the DevTools Memory panel.
- **4x throttling may not slow the worker** the way it slows the main thread
  (`Emulation.setCPUThrottlingRate` targets the page). The worker's Anim FPS barely moved under
  throttling (35 → 30), which points that way, so the throttled worker row is optimistic. A real phone settles it.

## Running on a real phone

1. Put the phone and the laptop on the same Wi-Fi network. Run `npm run dev` and open the
   `Network:` URL it prints (for example `http://192.168.1.23:5188`).
2. **Android**: use Chrome. For deeper data, connect over USB and open
   `chrome://inspect` → *inspect* on the laptop to get the Performance/Memory panels for the phone.
3. **iPhone**: use Safari. Enable *Settings → Safari → Advanced → Web Inspector*, then on a Mac
   open *Develop → [phone]* in Safari. Safari has no `longtask` or `performance.memory`, so those
   columns show `–`.
4. Close other tabs, keep the screen on, and plug the phone in (some phones throttle on battery).
   Use 3+ rounds. Tap **Download JSON** and/or **Copy CSV** (the copy works over plain http).
5. The run that decides it is on **our lowest-end target phone**.

## Caveats

- During a run the stage is a fixed overlay at the top of the viewport. Browsers throttle or skip
  offscreen image animation, and dotLottie freezes offscreen canvases, so a stage below the fold
  would make those formats look free. (Runs before 23 Nov 18:10 did not pin the stage, so re-check
  any grid numbers from them.)
- dotLottie keeps its default `freezeOnOffscreen: true`: in the scroll scenario only visible rows
  render. That is a real advantage of that player, but its Anim FPS is left blank there.
- TGS is played the way a web app without rlottie would: gunzip with `DecompressionStream`, then
  lottie-web canvas. Telegram's own clients use rlottie (native or wasm in a worker).

- **rAF FPS is main-thread smoothness**, which is what makes chat scrolling and typing jank.
  It is *not* the animation's own frame rate. GIF, video and CSS-in-SVG can decode or
  composite off the main thread, so they can stutter while rAF still shows 60 fps.
  To check that, watch them or use the DevTools Performance panel (frames track).
- **GIF and video decode memory is not in the JS heap.** Use Chrome Task Manager (*GPU process* +
  tab memory) or the Memory panel. A near-zero heap Δ for GIF or video does not mean free.
- **WebM alpha does not play on Safari.** iOS needs HEVC-with-alpha (`.mov`, made with Apple
  tools) or the MP4-on-white fallback, which only works on a solid white bubble (no dark mode).
- Lottie keeps rendering instances that are scrolled offscreen. Images and videos may be paused
  or skipped by the browser. This is a real difference, not a bug in the benchmark.
- Lottie-web mutates `animationData`, so each instance parses its own copy of the JSON.
  The parse cost shows up in TTFF and long tasks, the same way it would in the app.
- Each run uses its own blob URL, so the GIF/SVG image cache only helps *within* a run (many
  copies of the same reaction), as it would in the app.
- The scroll scenario sets `scrollTop` from rAF, so a busy main thread also slows the scroll
  itself. A finger fling on a phone scrolls on the compositor.
- **Headless and desktop numbers are only directional.** A 4x throttle is not a low-end phone
  (no GPU, thermal or memory-bandwidth limits).
