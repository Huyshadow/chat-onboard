# Telegram's reaction picker on Chromium: which thread does what, and how to keep it smooth

Written 19 Nov 2026. Read-only investigation.

**Builds on (not repeated here):**
- `chat-onboard/research_notes/Chromium animation for React chat/`: `chromium_pipeline.md` (threads, BeginFrame and deadlines, FailureReason, compositable properties), `react_animation_techniques.md` (will-change, WAAPI vs rAF), `benchmark_harness.md` (metrics, Perfetto SQL, protocol) and `repo_integration.md`.
- `chat-onboard/research_notes/2026-11-19-telegram-desktop/reaction-picker-animation.md` (behaviour and constants) and `reaction-animation-engine.md` (tlottie, 30 fps, caches).

**Code read:**
- chat-onboard `main` @ `3391399`, which equals `origin/main` (checked with `git ls-remote`).
- lottie-web 5.13.0 @ `bede03d2`.
- Chromium HEAD files fetched from chromium.googlesource.com on 19 Nov 2026. Electron 43.8.1 ships Chromium 150 (`repo_integration.md` §1), so line-level details can differ from HEAD.

**Labels:**
- **[src]**: I read it in Chromium source.
- **[doc]**: official Chrome or web.dev docs.
- **[code]**: our repo or lottie-web.
- **[inferred]**: my reasoning, not verified by a trace. Every millisecond number below is [inferred] until it has been measured (§5).

---

## 1. Summary

Almost all of Telegram's picker can run on Chromium's **compositor thread**, so it keeps animating while React re-renders the message list. To get that, the picker must only animate `transform`, `opacity`, `clip-path`, and scroll-linked `opacity`. Its pill background and shadow must be painted once and never animated.

Some parts always need the **main thread**: hover detection, the 300 ms and 25 ms timers, and *starting* each animation. Chromium delivers mouse moves to the main thread once per frame, just before rAF. So if the main thread is busy, the picker appears or starts late, but once an animation has started it stays smooth.

The Lottie icons are the one piece that would jank if we did it the obvious way, with lottie-web on the main thread. Render them in a **dedicated Worker into an OffscreenCanvas**, which sends its frames straight to Viz without the main thread. Use frames pre-rendered at build time at 1.24×DPR and 30 fps, fetched and decoded with `createImageBitmap` when the hovered message changes. Do that and the whole picker costs about 0 ms of main-thread time per animation frame.

Our current `FramePicker` differs in several ways:
- It shows on CSS `:hover` with no rest delay.
- It mounts a picker in every row.
- It loops an emoji keyframe forever.
- It has no assets, preload, worker or overflow flip.
- Our CSP and Trusted Types setup would block lottie-web's own worker build.

---

## 2. Where each picker piece lives

```
 OS input / vsync
      │
┌─────▼──────────────── Browser process (Electron "main" process) ───────────────────────────┐
│ UI thread: receives OS mouse/wheel → IPC to renderer.  IO thread / network service: fetch  │
│   (reaction .webp/.json downloads land here first; HTTP + Cache Storage)                    │
└─────┬───────────────────────────────────────────────────────────────────────────────────────┘
      │ input IPC                                                         ▲ fetch bytes
┌─────▼──────────────────────────── Renderer process (sandboxed) ───────────────────────────────┐
│ Compositor (impl) thread ── first stop for input; scroll; ticks cc animations               │
│   • message-list wheel/trackpad scroll (threaded) ............ piece 10                    │
│   • strip's own overflow scroll + scroll-timeline edge fades . piece 5                     │
│   • pill scale/opacity transitions (120/150 ms) .............. piece 2                     │
│   • expand: cap translateY, mid scaleY, clip-path inset ...... pieces 3-4, 8               │
│   • icon hover scale 1→1.24 (200 ms) ......................... piece 6                    │
│   • non-scroll input is forwarded to main ───────────────┐                                 │
│ Main thread (Blink + React) ◄────────────────────────────┘ mousemove/wheel rAF-aligned      │
│   • pointermove → hovered-message tracking, 300 ms / 25 ms / hide timers .. piece 1         │
│   • style recalc + commit ONCE per state change (starts each cc animation)                  │
│   • React renders the picker once; afterwards only data-state attribute writes             │
│ Raster / decode worker pool (compositor helpers)                                            │
│   • first raster of pill slices, icon tiles; clip-path native paint worklet per frame       │
│   • createImageBitmap(blob) decode (worker_pool::PostTask) ... piece 9                      │
│ Dedicated Worker "reaction-anim" (our code)                                                 │
│   • fetch + createImageBitmap + session cache; 30 fps clock; select/appear play-once       │
│     state; drawImage into OffscreenCanvas → own CompositorFrameSink ... pieces 7, 8, 9      │
└──────────────┬──────────────────────────────────────────────┬────────────────────────────────┘
               │ CompositorFrame (page)                       │ CompositorFrame (each OffscreenCanvas)
┌──────────────▼──────────────────── GPU process (Viz) ───────▼───────────────────────────────┐
│ Display-compositor thread: aggregates page frame + canvas surfaces (+ filter render passes) │
│ GPU main thread: GPU raster of tiles, draw, swap  → OS compositor → screen                  │
└─────────────────────────────────────────────────────────────────────────────────────────────┘
```

| Telegram piece | Main thread | Compositor thread | Raster workers | Our worker | Viz/GPU |
|---|---|---|---|---|---|
| 1. Rest-hover detection, 300 ms timer | **all of it** | forwards events | – | – | – |
| 2. Button fade+scale 1/3→2/3→1 | style once per state | ticks | first raster | – | draw |
| 3. Pre-drawn pill background+shadow | paint once | – | raster once | – | draw |
| 4. Expand/collapse strip (300/250 ms) | style once | ticks transforms + clip | clip mask/frame | – | draw |
| 5. Strip wheel scroll + edge fades | (optional wheel cap) | scroll + scroll-timeline | – | – | draw |
| 6. Icon hover scale 1→1.24 | style once | ticks | re-raster once (text) / none (canvas) | – | draw |
| 7. Select/appear Lottie, play once | send "hover" msg | – | – | **frames** | aggregate surface |
| 8. Context-menu unroll + appear wave | style once | ticks clip + opacity | clip mask/frame | schedules appears | draw |
| 9. Preload/decode/cache | 1 postMessage | – | decode | fetch + decode + cache | upload |
| 10. List scroll while open | none per frame | scrolls, overlay moves with content | new tiles | – | draw |

Sources for thread ownership:
- Commit and impl-only frames: `chromium_pipeline.md` Q1–Q2.
- Input routing and coalescing: [inside-browser-part4](https://developer.chrome.com/blog/inside-browser-part4) [doc] and `main_thread_event_queue.cc` [src].
- OffscreenCanvas sink: [canvas_resource_dispatcher.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/platform/graphics/canvas_resource_dispatcher.cc) calls `CreateCompositorFrameSink` (`:65`) and `SubmitCompositorFrame` (`:90`) [src].
- Decode on the worker pool: [image_bitmap_factories.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/modules/canvas/imagebitmap/image_bitmap_factories.cc) `DecodeImageOnDecoderThread` posted through `worker_pool::PostTask` (`:384-430`) [src].

---

## 3. Piece by piece: what Telegram does, what goes wrong if done naively, and the smooth way

### 3.1 Rest-hover detection: show after 300 ms at rest, timer restarts on every move

**Telegram.** On every mouse move over the history widget, `Manager::updateButton` restarts a 300 ms timer. Changing the hovered message hides the old button at once and pushes the reaction list, which starts preloading. All of this runs on Qt's GUI thread.

**Chromium facts.**
- Mouse input reaches the renderer's compositor thread first. Mouse moves are not scroll gestures, so they are forwarded to the main thread.
- `kMouseMove` and `kMouseWheel` are **rAF-aligned**: they are coalesced and dispatched once per frame, right before rAF ([`MainThreadEventQueue::IsRafAlignedEvent`](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/platform/widget/input/main_thread_event_queue.cc), `:890-909`) [src]. The Chrome docs say Chrome "coalesces continuous events (such as wheel, mousewheel, mousemove, pointermove, touchmove) and delays dispatching until right before the next requestAnimationFrame" ([inside-browser-part4](https://developer.chrome.com/blog/inside-browser-part4)) [doc].
- So a `pointermove` handler runs at most once per frame. If a React commit holds the main thread for 60 ms, no handler runs during those 60 ms.
- `setTimeout(300)` also runs on the main thread and fires late under load. That matches Telegram, whose timer is on the GUI thread too [inferred].

**Naive version.**
- `onPointerMove={() => setHovered(id)}` on each row. That re-renders on every frame of mouse movement.
- Or CSS `.chat-message:hover .picker {opacity:1}`, which is what we have now. It shows immediately with no rest delay, and every row carries its own picker.
- Reading `getBoundingClientRect()` inside the move handler forces a synchronous layout whenever React has just written to the DOM.

**Smooth way.**
- Use **one delegated, passive listener** on the scroller.
- Keep hover state in a plain object, not React state, and do no layout reads per move.
- Mount **one** picker per list, as Telegram has one `Manager` per list. The rows only carry `data-msg-key`.

```ts
// one controller per message list; no React state per move
let hoverKey: string | null = null, showTimer = 0;
list.addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'mouse' || e.buttons) return;            // Telegram: none while dragging/selecting
  const row = (e.target as Element).closest<HTMLElement>('[data-msg-key]');
  const key = row?.dataset.msgKey ?? null;
  if (key !== hoverKey) { hoverKey = key; picker.hideNow(); if (key) reactionAnim.preload(key); }
  if (picker.shown) return picker.onMove(e);                       // Telegram: once shown, moves go to applyParameters
  clearTimeout(showTimer);
  if (row) showTimer = setTimeout(() => picker.showFor(row), 300);
}, { passive: true });
list.addEventListener('pointerleave', () => { clearTimeout(showTimer); picker.hideAfter(picker.inside ? 0 : 300); });
```

**Stages and cost.** Each move frame runs one JS handler of about 0.05 ms [inferred], and no style, layout or paint. `showFor` writes one attribute and an anchor name (§3.2). That costs one style recalc plus the layout of the picker subtree only, in a single frame.

### 3.2 The hover button: 120 ms fade and scale 1/3→2/3, then 150 ms to full size when the pointer is near

**Telegram.** A `Hidden/Shown/Active/Inside` state machine, with scale 1/3, 2/3, 1 and 1. Opacity follows scale. The easing is sineInOut, and there is a 10 px "active" padding with hysteresis.

**Naive version.** Animating `width`/`height` or `top`/`left` from 12 px to 36 px means style, layout, paint and raster on every frame, all on the main thread. A rAF loop that writes `style.transform` is "compositor-friendly but not compositor-driven": it still needs the main thread on every tick (`chromium_pipeline.md` Q0 N1 §4).

**Smooth way.** Use CSS transitions keyed on `data-state`. Transform and opacity are compositable ([compositor_animations.cc `kCompositableProperties`](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/animation/compositor_animations.cc)) [src].

- **Start frame.** Style runs, layout does not, pre-paint updates the property trees, and paint records nothing new. Then commit. Blink's `PreCommit` creates the `cc::Animation`.
- **Later frames.** Impl-only frames: cc ticks the transform and Viz draws.
- **Retargeting** (Shown→Active midway) needs the main thread once, because Blink computes the current value and starts a new compositor animation (`chromium_pipeline.md` Q3).

```css
.rx-pill { position:absolute; transform-origin:50% 50%; transform:scale(.3333); opacity:0;
  transition: transform 150ms cubic-bezier(.37,0,.63,1), opacity 150ms cubic-bezier(.37,0,.63,1); }
.rx-pill[data-state=hidden], .rx-pill[data-from=hidden] { transition-duration:120ms; }
.rx-pill[data-state=shown]  { transform:scale(.6667); opacity:1; }
.rx-pill[data-state=active], .rx-pill[data-state=inside] { transform:scale(1); opacity:1; }
.rx-pill::before { content:''; position:absolute; inset:-10px; }   /* 10 px "active" zone, no geometry reads */
```

**Placement.**
- Put the single pill **inside the scroll content**: `.chat-messages` is already `position: relative` (`thread.css:127-140`). Anchor it to the hovered bubble with CSS anchor positioning: set `bubble.style.anchorName='--rx'` and give the pill `position-anchor:--rx`. Chromium 125+ supports it ([anchor positioning](https://developer.chrome.com/docs/css-ui/anchor-positioning-api)) [doc].
- The pill and its anchor share one scroll container, so the compositor scrolls them together (§3.10) [inferred].
- Fallback: read `offsetTop`/`offsetLeft` **once** in `showFor` and set `translate`.

**Don't** keep `will-change: transform` on the pill permanently. The fade and scale are composited animations, which promote the layer only while they run (`react_animation_techniques.md` §2).

### 3.3 The pre-drawn pill background and shadow

**Telegram.** `RoundAreaWithShadow` pre-renders 32 frames of "rounded rect plus box-blurred shadow" for scales 1/3→1. No frame ever has to blur.

**Chromium.**
- The browser does this pre-rendering for us, provided the shadow is **static**. A `box-shadow` is recorded into the display list once and rasterized into tiles once.
- After that, transform and opacity animations reuse the tiles. cc layers "are just textures which are reused" ([cc/animation/README.md](https://chromium.googlesource.com/chromium/src/+/HEAD/cc/animation/README.md)) [src].
- During a transform animation, cc rasters at the animation's **maximum** scale (`AdjustRasterScaleForTransformAnimation` → `MaximumAnimationToScreenScale`, [picture_layer_impl.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/cc/layers/picture_layer_impl.cc) `:1440-1452`) [src]. So the pill is rastered at scale 1 and sampled down. Its 3 px blur shrinks visually with it at 1/3. Telegram keeps the blur constant at every scale, so the two differ by under 1 px of blur at a size where nobody can see it [inferred].

**Naive version, and what to avoid:**
- Animating `box-shadow`, `border-radius`, or the pill's `height` → paint and raster every frame, on the main and raster threads.
- Animating `filter: drop-shadow()` → `kFilterRelatedPropertyMayMovePixels`, so the animation runs on the main thread (CA.cc `:415-419`) [src].
- A static `filter: drop-shadow()` on a wrapper whose child changes every frame is applied by Viz as a render-pass filter every frame. That is cheap on the GPU for a 44×148 px area, but it is not free [inferred].

**Smooth way.** Use the same 9-slice idea as Telegram's `FillWithImage`, built from three static slices (§3.4). Optional warm-up: the first show pays one raster of about 2 small tiles. That takes well under 1 ms of GPU raster [inferred], so no warm-up trick is needed.

### 3.4 Expanding into the vertical strip (+up to 100 px, 300 ms easeOutCirc; collapsing 250 ms)

**Telegram.**
- The pointer rests in the pill for 25 ms, then the height grows by `min(n·28+4, 100)` px, upward unless that would not fit.
- The corner radius goes from 16 to 18.
- Leaving collapses it (250 ms), either by scrolling back or by cross-fading.
- Hide timing: 0 ms after leaving if it was expanded.

**Naive version.**
- `height: 32px → 132px`: a layout every frame. If the pill sits in normal flow, its row reflows too, and with our `useScrollAnchor` and `ResizeObserver` that can shift the whole list.
- Animating `mask-image` gradient positions: paint every frame.
- Animating `clip-path` together with another paint-worklet property in the same animation: only one native paint-worklet property can be composited per animation (`chromium_pipeline.md` Q3, `ConcurrentNativePaintWorklets` experimental).

**Smooth way.** Lay out the expanded geometry **once**, at full size, and reveal it with transforms plus one clip.

```html
<div class="rx-pill" data-dir="up">                   <!-- §3.2 scale/opacity -->
  <i class="rx-cap top"></i><i class="rx-mid"></i><i class="rx-cap bottom"></i>   <!-- static bg+shadow -->
  <div class="rx-clip"><div class="rx-scroll">…icons…</div><i class="rx-fade top"></i><i class="rx-fade bottom"></i></div>
</div>
```
```css
.rx-cap, .rx-mid { position:absolute; inset-inline:0; background:var(--popover-bg); box-shadow:0 .5px 3px var(--rx-shadow); }
.rx-cap.top    { height:16px; border-radius:18px 18px 0 0; clip-path:inset(-8px -8px 0 -8px); }  /* keep shadow, cut seam */
.rx-cap.bottom { bottom:0; height:16px; border-radius:0 0 18px 18px; clip-path:inset(0 -8px -8px -8px); }
.rx-mid { bottom:16px; height:var(--rx-added); transform-origin:50% 100%; clip-path:inset(0 -8px); } /* sides only */
```
```ts
const ease = 'cubic-bezier(0,.55,.45,1)', d = open ? 300 : 250, A = added;  // px, computed once at expand
const dir = open ? 'normal' : 'reverse', o = { duration: d, easing: ease, fill: 'both' as const, direction: dir };
topCap.animate([{ transform: 'translateY(0)' }, { transform: `translateY(${-A}px)` }], o);
mid.animate([{ transform: 'scaleY(0)' }, { transform: 'scaleY(1)' }], o);
clip.animate([{ clipPath: `inset(${A}px 0 0 0 round 16px)` }, { clipPath: 'inset(0 0 0 0 round 18px)' }], o);
```

- The static `clip-path: inset(... -8px ...)` on each slice keeps the side shadows and cuts the shadow at the seams, so the three shadows join without double darkness.
- Both the shadow and the background are rasterized once at layout size. `scaleY(0→1)` has a maximum scale of 1, so there is no re-raster.

**Thread split.**
- The two transforms are pure compositor work.
- The `clip-path` animation is composited through a native paint worklet (`CompositeClipPathAnimation` is stable, `chromium_pipeline.md` Q3). Its mask is generated **per frame on a compositor helper thread**, not on the main thread [src: CA.cc `kCompositableProperties`; per-frame worklet raster is inferred from the paint-worklet design].
- The browser client also runs on Safari and Firefox, where `clip-path` animation is main-thread. There, skip the clip and fade each icon in (`opacity`, composited everywhere) at the moment the moving top cap passes it. That is also when Telegram starts each icon's appear Lottie.

**Main-thread work.**
- At the 25 ms debounce: one `setTimeout` re-armed per move.
- At expand: one geometry read for the direction (row rect against the scroller rect), then three `animate()` calls.
- Per frame: nothing.

**Collapse.**
- If scrolled less than 40 px: `rxScroll.scrollTo({top:0, behavior:'smooth'})`. A programmatic smooth scroll on a composited scroller is animated on the impl thread [inferred].
- Otherwise: cross-fade with opacity.

### 3.5 Wheel scroll inside the strip (max 2 icons per notch) and the 24 px edge fades

**Telegram.**
- Wheel events are taken only when the pill is Inside, and capped at ±56 px per event. A synthetic MouseMove then updates the hovered icon.
- Each gradient's opacity = `expandRatio × hiddenPx/24`.

**Chromium.**
- A **non-passive** `wheel` listener registers a wheel-event-handler region. A scroll that starts there "might be blocked on the main thread waiting for non-passive event handlers" (`kWheelEventHandlerRegion`, [main_thread_scrolling_reason.h](https://chromium.googlesource.com/chromium/src/+/HEAD/cc/input/main_thread_scrolling_reason.h) `:63-66`) [src].
- Root targets (window, document, body) are passive by default since Chrome 73 ([scrolling-intervention-2](https://developer.chrome.com/blog/scrolling-intervention-2)) [doc]. A listener on an element is not.
- After any scroll finishes, Blink marks hover dirty (`ScrollableArea::OnScrollFinished` → `MarkHoverStateDirty`, [scrollable_area.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/scroll/scrollable_area.cc) `:1178-1205`). The next frame dispatches a **fake mousemove** at the last pointer position (`MouseEventManager::RecomputeMouseHoverStateIfNeeded`, [mouse_event_manager.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/input/mouse_event_manager.cc) `:381-434`) [src]. So Telegram's "synthetic MouseMove after scroll" comes for free, but only at scroll **end** [inferred: I found no per-frame hover update during a scroll in these files].

**Naive version.**
- `onWheel` on the list or document with `preventDefault` → every wheel event in the chat waits for the main thread.
- A JS scroll handler that writes `mask-image` gradients per scroll event → main thread, plus paint on every event.

**Smooth way.**
- Use **native overflow scrolling** on `.rx-scroll`. The compositor scrolls it, and `overscroll-behavior: contain` stops scroll chaining into the chat.
- Drive the fades with a **scroll-timeline opacity animation**. That is composited when the scroller is composited (`chromium_pipeline.md` Q6; `kTimelineSourceHasInvalidCompositingState` otherwise).

```css
.rx-clip   { timeline-scope: --rx; }
.rx-scroll { height:100%; overflow-y:auto; scrollbar-width:none; overscroll-behavior:contain;
             scroll-timeline: --rx block; scroll-snap-type:y proximity; background:var(--popover-bg); }
.rx-scroll > * { scroll-snap-align:start; }                                 /* 28 px pitch */
.rx-fade { position:absolute; inset-inline:0; height:24px; pointer-events:none;
           animation: rx-fade linear both; animation-timeline: --rx; }
.rx-fade.top    { top:8px;    background:linear-gradient(var(--popover-bg),transparent); animation-range:0px 24px; }
.rx-fade.bottom { bottom:8px; background:linear-gradient(transparent,var(--popover-bg));
                  animation-direction:reverse; animation-range:calc(100% - 24px) 100%; }
@keyframes rx-fade { from { opacity:0 } to { opacity:1 } }
```

- To multiply by `expandRatio`, give the fades' wrapper an opacity animation that runs with the expand.
- The opaque `background` on `.rx-scroll` matters on 1× displays. A scroller that is not opaque for LCD text may not be composited (`kNotOpaqueForTextAndLCDText`, same header `:32-33`) [src]. Then its scroll and scroll timeline fall back to main-thread repaint [inferred for DPR 1; on Retina, compositing is preferred over LCD text].
- The "≤2 icons per notch" cap is the one Telegram detail that needs a non-passive wheel listener. If we want it, attach `{passive:false}` **only to `.rx-pill` while it is Inside**, so the blocking region is just the pill. Snap scrolling alone gets close [inferred].

### 3.6 Icon hover: scale 1→1.24 over 200 ms, re-rendered sharp at the bigger size

**Telegram.** Above 1.0 the icon is re-rasterized at `round(size×1.24)` rather than upscaled. Neighbours don't move.

**Chromium raster-scale rules** ([picture_layer_impl.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/cc/layers/picture_layer_impl.cc)) [src]:

| Case | What cc does | Result at 1.24 |
|---|---|---|
| Composited `transform` animation (CSS transition or WAAPI) | Entering the animation: raster at `MaximumAnimationToScreenScale` (`:1268-1278`, `:1440-1452`) | Sharp during the animation. Exiting re-rasters once at the final ideal scale (`:1281-1284`) |
| `will-change: transform` + composited animation | Same max-scale rule; it also never shrinks raster scale (`:1454-1459`) and keeps it after the animation | Sharp |
| `will-change: transform` + **non-animated** jump to `scale(1.24)` (e.g. the reduced-motion path, or rAF/JS writes) | Raster scale is not raised while it is at least the native scale (`kMinScaleRatioForWillChangeTransform`, `:66-69`, `:1347-1353`, `:1556-1575`) | **Blurry**: a 1× texture upscaled 1.24× |
| No will-change + JS/rAF writes a new scale every frame | Raster scale follows the ideal scale (`:1356-1357`) | Sharp, but **re-rasters every frame** |
| `<canvas>` / OffscreenCanvas element | Foreign layer, a texture; a transform just samples it (no Blink raster) | Sharp only if the backing store is ≥1.24×DPR |
| `<img>` alone in its layer | "Directly composited image": raster at intrinsic size (`:1243-1262`) | Sharp if the intrinsic size is ≥1.24×DPR |

**Smooth way.**
- The icon element is a canvas (§3.7) whose backing store is `ceil(22×1.24×DPR)` = 56 px at DPR 2 (64 px for the 26 px menu icon). Scaling it is then compositor-only with no raster at all, and it looks like Telegram's re-rasterized icon.
- Use a CSS transition on `transform`, with no permanent `will-change`.

```css
.rx-icon { width:22px; height:22px; transition: transform 200ms cubic-bezier(.37,0,.63,1); }
.rx-icon[data-hover] { transform: scale(1.24); }   /* set from the strip's pointermove hit-test, like Strip::setSelected */
```
```ts
canvas.width = canvas.height = Math.ceil(22 * 1.24 * devicePixelRatio);   // render big, show at 22 css px
```
- Hit-test the hovered icon the way Telegram does: one `pointermove` on the strip, `index = round((y + scrollTop) / 28)`. Write `data-hover` only when the index changes. That is one style recalc per icon change. Per-icon `pointerenter` also works.
- Pitch 28 px against 22×1.24 = 27.3 px means no overlap in the hover strip, so no `z-index` change is needed. Changing `z-index` would re-record paint order on the main thread.

### 3.7 The Lottie: "select" plays once on hover and is never restarted mid-play; "appear" plays once on reveal; frame 0 at rest

**Telegram.**
- `AnimatedIcon` renders the next frame on a GCD thread with tlottie, 30 fps, two frames in flight.
- The GUI thread only blits. If a frame is late, Telegram delays the timeline rather than dropping frames (`reaction-animation-engine.md` §2.2–2.3).

**Renderer options in Chromium** (per-frame costs are for one 56 px icon at 30 fps; all **[inferred]** until measured with §5):

| Option | Per-frame work runs on | Main thread per frame | Keeps playing while main is blocked? | Notes |
|---|---|---|---|---|
| lottie-web **SVG**, main thread | JS property interpolation + DOM attribute writes → style, paint (main); raster (workers/GPU) | ~0.3–2 ms + paint invalidation | **No** | Shape count scales with layers; avoid |
| lottie-web **canvas**, main thread | JS interpolation + Canvas2D calls on main; GPU process replays them | ~0.3–1.5 ms | **No** | Canvas is a foreign layer, so no Blink paint, but JS is on main |
| lottie-web `lottie_worker` build, **SVG** mode | Worker computes, then posts DOM diffs back (`SVGupdated`, `worker_wrapper.js:375-415`) that **main applies** | DOM mutations + paint | **No** | Looks off-main but is not [code] |
| lottie-web `lottie_worker`, **canvas** + OffscreenCanvas | Worker: JS + Canvas2D, `transferControlToOffscreen` (`worker_wrapper.js:990-1012`) | 0 | **Yes** | Created as a `blob:` worker (`:543-547`), which our CSP blocks (§6). Without OffscreenCanvas it falls back to replaying instructions on main (`:420-430`) |
| thorvg/rlottie **wasm** in a Worker → OffscreenCanvas | Worker CPU raster → `putImageData`/`drawImage` | 0 | Yes | Same design as tdesktop's tlottie; good for user or custom Lottie |
| **Pre-rendered frames** (`ImageBitmap[]`) blitted in a Worker → OffscreenCanvas | Worker `drawImage` only (~0.05 ms) | 0 | **Yes** | **Recommended for our fixed reaction set.** Memory in §3.9 |
| Sprite strip + WAAPI `steps(N)` on `transform` | Compositor; tiles near the clip rastered on workers | 0 | Yes | No worker. `ConvertTimingForCompositor` puts no limit on the easing type ([CA.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/animation/compositor_animations.cc)) [src]; that `steps()` composites is [inferred], so check the Animations track. Each restart = one main-thread `animate()` |
| Animated WebP `<img>` | Compositor ticks frames (`cc/trees/image_animation_controller.h`; "cc also handles all animation of animated gifs", [how_cc_works](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/how_cc_works.md)); per-frame decode on raster workers | 0 | Yes | Can't "play once from frame 0 on hover" without swapping `src` (main thread + re-decode) |
| VP9-alpha WebM `<video>` | Media threads → Viz | 0 | Yes | Heavy for 22 px icons; Safari has no VP9 alpha |

Why the worker path is main-thread-independent:
- An OffscreenCanvas owns its own `CompositorFrameSink` and submits frames on its own BeginFrames (`canvas_resource_dispatcher.cc:65, 90, 201-266`) [src].
- web.dev: "the busy main thread does not influence the animation running on a worker" ([offscreen-canvas](https://web.dev/articles/offscreen-canvas)) [doc].

**Smooth way (the recommendation).**
- **One** dedicated `reaction-anim` worker.
- Each icon is a `<canvas>` whose control has been transferred to the worker.
- The worker owns the 30 fps clock, the play-once state and the cache. The main thread sends only events.

```ts
// main: once per icon mount
const off = canvas.transferControlToOffscreen();
animWorker.postMessage({ t: 'attach', slot, reactId, kind: 'strip', canvas: off }, [off]);
// main: on hover-index change / reveal (one message, no per-frame traffic)
animWorker.postMessage({ t: 'hover', slot, on: true });
animWorker.postMessage({ t: 'appear', slot, at: performance.now() + delayMs });  // §3.8 wave
```
```ts
// worker: Telegram's Strip::setSelected + AnimatedIcon, 30 fps, delay-not-drop
function onHover(s: Slot, on: boolean) {
  s.hovered = on;
  if (on && s.appeared && !s.playing && !s.playedThisHover) { s.playing = 'select'; s.t0 = now(); s.playedThisHover = true; }
  if (!on && !s.playing) s.playedThisHover = false;      // cleared only when finished AND left
}
function tick(ts: number) {                              // worker rAF in Chromium; setTimeout(33) fallback
  for (const s of active) {
    const f = Math.floor((ts - s.t0) / (1000 / 30));
    if (f === s.lastFrame) continue;                      // draw only when the 30 fps frame changes
    const frames = cache.get(s.reactId, s.playing!);
    if (f >= frames.length) { s.playing = null; draw(s, cache.get(s.reactId,'select')[0]); if (!s.hovered) s.playedThisHover = false; continue; }
    draw(s, frames[f]); s.lastFrame = f;
  }
  if (active.size) requestAnimationFrame(tick);
}
```
- At rest an icon shows `select[0]`, drawn once. A slot stops ticking when it has nothing to play, so idle cost is 0.
- `requestAnimationFrame` exists in Chromium dedicated workers ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/DedicatedWorkerGlobalScope/requestAnimationFrame), cited in `chromium_pipeline.md` Q0). Keep a `setTimeout(33)` fallback for other engines.
- **Concurrency.** At most about 8 slots tick at once: the hovered icon's select plus the appear wave. A 30 fps blit of 8 × 56 px bitmaps is well under 1 ms of worker time per 33 ms [inferred].
- **Reduced motion.** Never start select or appear; frame 0 only.

### 3.8 Context-menu strip: unrolls with the menu (200 ms easeOutCirc), each icon plays "appear" as the edge reaches it

**Telegram.**
- `PanelAnimation` reveals rather than stretches:
  - width starts at 0.5 and finishes at 60 % of the duration
  - height starts at 0.3 and finishes at 90 %
  - opacity starts at 0.2 and finishes at 30 %
- The strip clip grows from 46 px to full width. `clearAppearAnimations` makes every icon play "appear" when the clip reaches it.

**Our app.** There is **no HTML context menu** today (grep for `contextmenu` in `frontend/src` finds nothing). A native Electron `Menu` can't host the strip, so this has to be an HTML menu.

**Naive version.**
- `transform: scale(.5,.3)→1` on the whole menu distorts the text (it stretches rather than reveals).
- Animating `width`/`height` → layout every frame.
- Starting each icon's appear with `setTimeout` on the main thread → late under load.

**Smooth way.** Use two nested clips, each with one native paint-worklet property, which keeps within "one per animation". Each axis gets its own timing, and opacity is on a third element.

```ts
const e = 'cubic-bezier(0,.55,.45,1)';
outer.animate([{ clipPath: 'inset(0 50% 0 0 round 20px)' }, { clipPath: 'inset(0 0 0 0 round 20px)' }], { duration: 120, easing: e, fill: 'both' }); // width 0.5→1 in 60 %
inner.animate([{ clipPath: 'inset(0 0 70% 0)' }, { clipPath: 'inset(0)' }], { duration: 180, easing: e, fill: 'both' });                          // height 0.3→1 in 90 %
menu.animate([{ opacity: .2 }, { opacity: 1 }], { duration: 60, easing: e, fill: 'both' });                                                  // opacity in 30 %
// appear wave: time when the clip's right edge passes icon i (invert easeOutCirc), handed to the worker once
const inv = (p: number) => 1 - Math.sqrt(1 - p * p);            // t for easeOutCirc(t) = p
const delays = icons.map((x) => 120 * inv(Math.max(0, (x + 16 - 0.5 * W) / (0.5 * W))));
animWorker.postMessage({ t: 'appearWave', slots, t0: performance.now(), delays });
```
- `fill: 'both'` with no `endDelay`. A non-zero `endDelay` makes `ConvertTimingForCompositor` refuse, which sends the animation to the main thread (CA.cc) [src].
- Ignoring a right-button release within 300 ms of opening (`kAcceptClicksAfter`) is a `pointerup` check on the main thread. Discrete events are dispatched immediately, not rAF-aligned ([inside-browser-part4](https://developer.chrome.com/blog/inside-browser-part4)) [doc].
- The menu's `box-shadow` stays static on an unclipped sibling (§3.3).

### 3.9 Preload, decode, cache

**Telegram.**
- Downloads start when the hovered message changes, 300 ms before the button shows.
- There is one decoded `AnimatedIcon` per document for the whole session.
- Bytes are kept in an encrypted disk cache.

**Chromium facts.**
- `fetch` bytes arrive through the network service.
- `createImageBitmap(blob)` decodes on a **worker-pool thread**, not the calling thread ([image_bitmap_factories.cc `:384-430`](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/modules/canvas/imagebitmap/image_bitmap_factories.cc)) [src]. It is available in workers too.
- `<img>` images are decoded by cc on raster workers into a software or GPU decode cache. The GPU cache sits in discardable GPU memory and can be evicted, which forces a later re-decode ([how_cc_works §Image Decoding](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/how_cc_works.md)) [src].
- `img.decode()` makes sure the first paint does not wait for a decode ([HTML spec](https://html.spec.whatwg.org/multipage/embedded-content.html#dom-img-decode)) [doc]. It gives no session-long cache guarantee.

**Naive version.**
- Fetch and decode at click or show time, which gives a blank icon for a few frames.
- Decode on the main thread (`new Image()` + `drawImage` before decode).
- Parse a 300 KB Lottie JSON with `JSON.parse` on main per mount.
- A `useEffect` per row that creates players.

**Smooth way.**
- Do all of it **in the reaction-anim worker**. The main thread sends `{t:'preload', reactIds}` when the hovered message changes (§3.1).
- The worker caches by `(reactId, kind, sizeBucket, dpr)` for the session, like `CachedIconFactory`. It is shared by the hover pill, the context menu and every chat.

```ts
// worker
const cache = new Map<string, Promise<ImageBitmap[]>>();
function frames(id: string, kind: 'select' | 'appear', px: number) {
  const k = `${id}/${kind}/${px}`;
  if (!cache.has(k)) cache.set(k, (async () => {
    const r = await fetch(`/reactions/${id}/${kind}@${px}.webp`);         // build-time 30 fps animated WebP / atlas
    const dec = new ImageDecoder({ data: r.body!, type: 'image/webp' });  // WebCodecs; or one atlas + createImageBitmap(blob,sx,sy,sw,sh)
    await dec.tracks.ready; const n = dec.tracks.selectedTrack!.frameCount, out: ImageBitmap[] = [];
    for (let i = 0; i < n; i++) { const { image } = await dec.decode({ frameIndex: i }); out.push(await createImageBitmap(image)); image.close(); }
    return out;
  })());
  return cache.get(k)!;
}
```

**Memory** [inferred arithmetic, RGBA8]:
- Hover strip: a 56² frame is 12.5 KB. A select of about 45 frames (1.5 s at 30 fps) is about 0.56 MB, and an appear of about 21 frames is about 0.26 MB. That is about 0.8 MB per reaction.
- Menu: a 64² frame is 16 KB, so about 1.1 MB per reaction.
- Six seeded reacts (`chat-domain.ts:129-136`) in both sizes come to about **12 MB**.
- If that is too much, keep the compressed WebP and decode two frames ahead with `ImageDecoder`, which is Telegram's "two frames in flight". That costs about 30 KB per playing icon plus decode time on the worker.

**Never wait on the network.** If frames aren't ready, draw the static poster (or the emoji glyph we have today) and skip the Lottie. Telegram skips missing assets the same way.

**Persist the bytes:** use `Cache Storage` (Telegram uses its disk cache). We do not need a rendered-frame disk cache for pictures this small.

### 3.10 Scrolling the message list while the strip is open; messages arriving

**Telegram.**
- Hovered message changes → hide immediately.
- Inside → the wheel goes to the strip.
- Item repaints are skipped for 100 ms after a scroll.

**Chromium.**
- Wheel and trackpad scrolling of a composited scroller is handled on the compositor thread and does not wait for the main thread unless a non-passive wheel listener covers the point (§3.5) [src/doc].
- An overlay that is **inside the scroll content** (absolute, a descendant of `.chat-messages`) is in the same scroll node, so the compositor moves it in the same frame as the messages. It never detaches [inferred from property trees: same scroll-translation node].
- `position: fixed`, or a portal to `body` repositioned from `scroll` events, lags at least one frame. `scroll` events are dispatched to main asynchronously, so the lag grows with main-thread load ([scroll-animation case study](https://developer.chrome.com/blog/scroll-animation-performance-case-study), cited in `react_animation_techniques.md` §5) [doc].
- Hover is recomputed when the scroll **finishes** (fake mousemove, §3.5). Mid-scroll, the picker stays on the message it was opened for. At scroll end our `pointermove` sees a new `hoverKey` and hides it, which matches Telegram's "hovered message changed → hide".
- The scroller's compositing on 1× displays: `.chat-messages` has no background of its own (`thread.css:127-140`; the background is on the parent at `:36-42`). See §3.5 on `kNotOpaqueForTextAndLCDText` [src header; impact inferred].

**Incoming messages while it is open.**
- The React commit appends rows (the list is not virtualized, `MessageList.tsx:53-74`) and `useScrollAnchor` writes `scrollTop` in a layout effect. That frame runs style and layout on main.
- Already-running composited animations continue as partial frames, but **new** hover state changes wait for the commit (§3.1).
- Rows are `memo` and `actions` is memoized (`ConversationView.tsx:98`, `BrowserThread.tsx:64-67`), so a new message re-renders only the new row and the receipt row.
- Keep picker state out of `MessageRow` props so hovering never re-renders a row.
- With CSS anchor positioning (§3.2) the pill follows its bubble when older history is prepended. With offset-based placement, re-read on `ResizeObserver` of the list.

---

### 3.11 Electron and browser specifics

- **Same Chromium, pinned.** Electron 43.8.1 = Chromium 150 (`repo_integration.md` §1). Everything above applies. Check `chrome://gpu` in a dev BrowserWindow for "Rasterization: Hardware accelerated". The app sets no Chromium switches (`main-window.ts:14-35`, `web-prefs.ts:4-20`).
- **`backgroundThrottling` defaults to true.** It throttles animations and timers when the page is in the background ([Electron WebPreferences](https://www.electronjs.org/docs/latest/api/structures/web-preferences)) [doc]. That is fine for a picker, but our worker clock must not treat a long gap as "advance N frames". Like Telegram, delay the timeline.
- **Unfocused window.** Blink skips the post-scroll synthetic hover unless the page is focused (`should_page_receive_mouse_hover`, `mouse_event_manager.cc:396-402`) [src]. Telegram reacts to hover in an inactive window, so test hovering an unfocused Electron window [inferred difference].
- **120 Hz ProMotion.** Budgets halve (8.33 ms). Compositor-only pieces are barely affected, and the 30 fps Lottie lands on every 4th vsync (`chromium_pipeline.md` Q2).
- **Browser client.**
  - Safari and Firefox don't composite `clip-path` animations: use the opacity-reveal fallback (§3.4).
  - Safari has OffscreenCanvas 2D (since 16.4/17). Use `setTimeout` if worker rAF is missing.
  - Feature-detect `animation-timeline` and anchor positioning.
- **Reduced motion.** Blink itself refuses compositor animation under forced reduced motion (`kAcceleratedAnimationsDisabled`, `chromium_pipeline.md` Q3). Our CSS must also switch to instant state changes and no Lottie. Use a composited animation with near-zero duration, not a static `scale(1.24)` jump on a `will-change` layer (§3.6, blur).

---

## 4. Per-frame budget

All figures are **targets or [inferred] estimates**. Prove them with §5. Budget per vsync: 16.67 ms at 60 Hz, 8.33 ms at 120 Hz. cc subtracts a 1 ms fudge and a draw estimate (`chromium_pipeline.md` Q2).

| Piece | Stages on the **start** frame | Stages on **each later** frame | Main / frame | Compositor / frame | Raster workers / frame | Our worker / frame | Viz/GPU / frame |
|---|---|---|---|---|---|---|---|
| Hover tracking (moving) | input → JS handler | same, rAF-aligned | ≤0.1 ms | forward event | 0 | 0 | 0 |
| Button show/scale/opacity | style, pre-paint, commit, (first show: raster) | impl animate → draw | ≤0.5 ms once; then **0** | <0.05 ms | first show only (~2 tiles) | 0 | 1 quad |
| Expand/collapse | style + 1 geometry read + 3 `animate()` + commit | impl animate (2 transforms + clip) → draw | ≤1 ms once; then **0** | <0.1 ms | clip mask ≈44×148 px | 0 | ~6 quads |
| Edge fades | – | impl scroll-timeline opacity | **0** | <0.05 ms | 0 | 0 | 2 quads |
| Strip scroll | – | impl scroll | **0** (no wheel listener) | <0.1 ms | new tiles if any | 0 | – |
| Icon hover scale | style (data-hover) + commit | impl animate | ≤0.3 ms once; then **0** | <0.05 ms | 0 (canvas) | 0 | 1 quad |
| Select/appear Lottie (30 fps) | postMessage | worker `drawImage`, own CompositorFrame | **0** | 0 | 0 | ≤0.1 ms per icon blit (pre-rendered); ≤2 ms if wasm Lottie | 1 extra surface per canvas |
| Menu unroll + appear wave | style + 3 `animate()` + 1 postMessage | impl animate 2 clips + opacity | ≤1 ms once; then **0** | <0.1 ms | 2 clip masks | ≤8 blits | ~4 quads |
| List scroll, strip open | – | impl scroll; overlay in same scroll node | **0** | <0.2 ms | tiles for newly exposed rows | 0 | – |
| **Picker total while animating** | | | **≤1 ms on start frames, 0 after** | **<0.5 ms** | **<1 ms** | **<1 ms per 33 ms** | – |

The picker's own main-thread cost is ≈0 per animation frame. What remains is **latency to start**: on a busy main thread, a hover or click waits for the current task to finish. Keep React tasks under 50 ms (no LoAF) while the user is pointing at messages.

---

## 5. What to measure, and pass/fail

**Set-up.**
- Use a packaged build (`DESKFLOW_E2E_PACKAGED=1`) and the built web client, running headed at 60 Hz, then again at 120 Hz.
- Run with 1× and 4× CPU throttle (`benchmark_harness.md` Q6).
- Add a **main-thread stressor** during the scenario: `setInterval(() => { const t = performance.now(); while (performance.now() - t < 80); }, 100)`.
- Add an **incoming-message burst** of 20 messages through the fake server.

**DevTools Performance** ([reference](https://developer.chrome.com/docs/devtools/performance/reference)) [doc]:
- **Frames track:** green, yellow (partial) or red (dropped).
- **Animations track:** every picker animation must have **no red triangle**. Click a triangle to see the compositing failure reason (the `FailureReason` flags in `chromium_pipeline.md` Q3).
- **Main track:** during expand, collapse, hover-scale and Lottie playback, there must be **no `Layout`, `Paint` or `Recalculate Style` per frame** after the start frame.
- **Compositor / Raster / GPU tracks:** check where the clip-path masks and tile rasters land.
- **Worker track:** `reaction-anim` drawImage tasks at about 33 ms intervals.
- **Capture settings → Enable advanced paint instrumentation:** opens the **Layers** tab. Use it only for diagnosis, because it adds overhead.

**Rendering tab** ([rendering perf](https://developer.chrome.com/docs/devtools/rendering/performance)) [doc]:
- **Paint flashing:** expanding, scrolling the strip and hover-scaling show **no green flashes** after the first frame.
- **Layer borders:** check that the pill slices, clip and canvases are layers, and that rows are not.
- **Frame rendering stats.**
- **Scrolling performance issues:** flags non-passive wheel or touch handlers over the list.

**Layers panel:**
- With the strip open, picker layers ≤ ~15: 3 slices, clip, scroller, 2 fades, about 8 canvases.
- No layer per message row.

**chrome://tracing / Perfetto** (Electron: `contentTracing`, `benchmark_harness.md` Q5). Categories:
- `cc,viz,gpu,benchmark,input,latencyInfo,blink.user_timing,devtools.timeline,disabled-by-default-devtools.timeline.frame,disabled-by-default-histogram_samples`
- Add `disabled-by-default-cc.debug.scheduler` to see deadline modes.

**Analysis:**
- Use `PipelineReporter` / `ChromeFrameReporter` states (presented, partial, dropped).
- Run the SQL in `benchmark_harness.md` Q3 between `performance.mark('rx:start')` and `'rx:end'`.
- Use `EventLatency` for hover-to-visual latency.
- Add an in-page `PerformanceObserver` for `long-animation-frame` and `event`.

| Metric | Pass | Fail |
|---|---|---|
| Non-composited picker animations (Animations track / Lighthouse `non-composited-animations`) | 0 | any |
| Main-thread Layout+Paint events per frame during an expand/collapse/hover-scale (after the start frame) | 0 | ≥1 |
| Dropped frames during expand + hover scale, idle main, 60 Hz / 120 Hz | 0 / ≤1 per animation | more |
| Same, under the 80 ms stressor | compositor animations continue (partial frames OK), dropped ≤ 5 % | animation visibly freezes, or >5 % dropped |
| Lottie frame interval in the worker, p95, under the stressor | ≤ 40 ms (30 fps target) | > 50 ms |
| Show delay: last pointermove → first frame with pill opacity > 0, idle | 300–320 ms | < 290 ms (no debounce) or > 340 ms |
| Hover → icon scale start (EventLatency / first changed frame), idle / 4× throttle | ≤ 1 frame / ≤ 50 ms | more |
| Click on icon → INP (event timing) | ≤ 100 ms | > 200 ms |
| `pointermove` handler self time | ≤ 0.1 ms | > 0.5 ms |
| LoAF > 50 ms attributed to picker scripts | 0 | any |
| First select frame visible after hover when preloaded | same frame as the scale start | blank or emoji fallback |
| Decoded frame cache (worker heap, `performance.measureUserAgentSpecificMemory` or Task Manager) | ≤ 15 MB | > 30 MB |
| Picker GPU memory (MemoryInfra `cc` / `gpu` probes) | ≤ 10 MB | > 25 MB |

---

## 6. Gaps in our current picker code

Repo `chat-onboard` `main` @ `3391399`. Paths are relative to `frontend/src/`.

| # | Telegram behaviour | Ours today | Where | Fix (section) |
|---|---|---|---|---|
| 1 | One hover button per list (`Manager`) | A full `FramePicker` (span + button + effect hooks) in **every** sent row; hidden with `opacity:0` | `renderer/features/chat/presentation/components/thread/MessageRow.tsx:91-96`; `renderer/features/chat/presentation/components/FramePicker.tsx:158-216` | One shared picker per list (§3.1–3.2) |
| 2 | Shows after 300 ms at rest; Shown/Active/Inside, scale 1/3→2/3→1 | Instant `:hover`/`:focus-within` opacity fade (120 ms), no rest delay, no scale, no "near" state | `renderer/.../thread/thread.css:428-443` (fade `:435-437`, hover rule `:439-441`) | Rest timer + `data-state` transitions (§3.1–3.2) |
| 3 | Pointer rests 25 ms in the pill → vertical strip expands (+100 px), scrollable | Click opens a horizontal menu; mounted on open (`{open && …}`), no open/close animation | `FramePicker.tsx:184-191`; `thread.css:469-478` | Laid-out strip revealed with transforms + clip (§3.4) |
| 4 | Expansion flips down near the top edge | Menu is always above (`bottom: calc(100% + 6px)`) inside `.chat-messages { overflow-y:auto }`, so it is **clipped** on the top message | `thread.css:469-473`, `:127-140` | Direction from one rect read at expand (§3.4) |
| 5 | Hover scale 1→1.24, 200 ms sineInOut, sharp | `translateY(-4px) scale(1.3)` over 150 ms `--ease` on an emoji **text** glyph. Composited, raster at max animation scale, so OK, but the values differ | `thread.css:480-485` | `scale(1.24)`, 200 ms `cubic-bezier(.37,0,.63,1)`, canvas icon (§3.6) |
| 6 | Select Lottie plays **once**, not restarted mid-play, frame 0 at rest | `@keyframes chat-frame-play` 700 ms **infinite** while hovered | `thread.css:487-493`; `FramePicker.tsx:195` | Worker play-once state machine (§3.7) |
| 7 | Hover state off the UI tree (`Strip::setSelected`) | `useState(playing)` set on every `pointerenter`/`leave`/`focus` → React re-render of the menu each time (main thread) | `FramePicker.tsx:160, 195-197` | `data-hover` attribute + worker message (§3.6–3.7) |
| 8 | Lottie assets, preloaded on hover change, session cache | Static emoji glyphs only (`FRAME_REACTS = SEEDED_REACTS`); no assets, preload, decode or cache | `FramePicker.tsx:6-17`; `shared/domain/chat-domain.ts:129-136` | Build-time 30 fps frames, worker cache (§3.9) |
| 9 | Off-thread Lottie | No worker. Adding one hits two blockers: (a) CSP `worker-src 'self'` (`main/adapters/security/csp.ts:26`; web `scripts/web/server.ts:105`) **blocks lottie-web's `blob:` worker** (`lottie-web/player/js/worker_wrapper.js:543-547`); (b) the Trusted Types policy is created once and its `createScriptURL` closure keeps the **first** allowed URL (`renderer/lib/trusted-worker.ts:15-28`), so a second worker URL (the search worker already uses it, `search-client.ts:7`) would throw | as listed | Bundle our own `reaction-anim.worker.ts` with Vite `?worker&url`, and turn the policy into an allow-list of bundled worker URLs. Do **not** add `blob:` to `worker-src` |
| 10 | Context-menu strip with unroll + appear wave | No HTML context menu at all | grep `contextmenu` in `frontend/src` → none | New menu (§3.8) |
| 11 | Shadow pre-drawn, never animated | `box-shadow: var(--shadow-popover)` is static: **OK**. Keep it static when adding motion | `thread.css:472`; `renderer/app/theme.css:142-143` | §3.3 |
| 12 | Scroller composited for smooth scrolling | `.chat-messages` has no opaque background of its own (the parent has it). On 1× displays this may make it non-composited (`kNotOpaqueForTextAndLCDText`) [inferred] | `thread.css:127-140`, `:36-42` | Give `.chat-messages` `background: var(--background)`, then check Layers |
| 13 | Busy GUI thread only delays the *start* of an animation | List is not virtualized; each commit maps all items (rows are memo). Large histories mean longer commits, so later hover starts | `MessageList.tsx:53-74` | Keep commits under 50 ms; consider `content-visibility:auto` per day group (`react_animation_techniques.md` §2) |
| 14 | Reduced motion: no animation | Handled for the hover keyframe and the opacity transition: **OK** | `thread.css:435-437, 481-483, 494-496` | Extend to the new pieces (§3.11) |
| 15 | Click on the collapsed pill sends the quick reaction | Trigger toggles the menu; the like button shows my top react (Zalo PC pattern) | `FramePicker.tsx:184-190` | Product choice (Zalo vs Telegram); not a performance gap |

---

## 7. Open points (not verified here)

- That `steps()` easing on a WAAPI transform composites in Chromium 150: confirm in the Animations track (§3.7).
- That the clip-path paint-worklet mask is produced per frame on a compositor helper thread rather than the main thread, and what it costs: confirm in a trace (§3.4).
- That an abs-positioned, anchor-positioned overlay in the same scroller moves in the same compositor frame as its anchor during threaded scroll: confirm by scrolling with Paint flashing on and recording a trace (§3.10).
- That hover is not recomputed mid-scroll: I found only the scroll-finish and post-layout `MarkHoverStateDirty` call sites in the files I read (`scrollable_area.cc:1204`, `local_frame_view.cc:2150`).
- That `runtime_enabled_features.json5` has moved: it 404s at HEAD, so I could not re-check `CompositeClipPathAnimation` there. The status is taken from `chromium_pipeline.md` (12 Nov).
- Unfocused-window hover in Electron on macOS (§3.11).
- All ms and MB figures: run the §5 protocol to replace them with measurements.
