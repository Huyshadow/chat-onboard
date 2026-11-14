# Chromium rendering and animation pipeline (main thread vs compositor) as of Nov 2026

Source labels used below: **[src]** means I read it in Chromium HEAD source pulled on 2026-11-12 through `chromium.googlesource.com/.../+/HEAD/<path>?format=TEXT`. **[doc]** means official documentation. **[notion]** means a seed page. **[inferred]** means my own reasoning, not a quoted source. Chromium HEAD (Nov 2026) is around M159 ([Electron releases](https://releases.electronjs.org/)), so line-level details may differ from the Chromium version a given Electron build ships.

Shorthand links used repeatedly:
- CA.h = [third_party/blink/renderer/core/animation/compositor_animations.h](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/animation/compositor_animations.h)
- CA.cc = [third_party/blink/renderer/core/animation/compositor_animations.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/animation/compositor_animations.cc)
- LoF = [docs/life_of_a_frame.md](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/life_of_a_frame.md)
- SCHED = [cc/scheduler/scheduler.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/cc/scheduler/scheduler.cc)
- CCANIM = [cc/animation/README.md](https://chromium.googlesource.com/chromium/src/+/HEAD/cc/animation/README.md)
- BLINKANIM = [third_party/blink/renderer/core/animation/README.md](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/animation/README.md)
- RNG-ARCH = [RenderingNG architecture](https://developer.chrome.com/docs/chromium/renderingng-architecture)
- N1 = [Notion: Chromium Rendering Deep Dive — Pixel, Threads & 16.67ms](https://app.notion.com/p/Chromium-Rendering-Deep-Dive-Pixel-Threads-16-67ms-408c53c1d44c8192abe3d29b4b05de8a)
- N2 = [Notion: Chromium Animation Internals — Source Map & 12-Session Reading Guide](https://app.notion.com/p/Chromium-Animation-Internals-Source-Map-12-Session-Reading-Guide-40ec53c1d44c81babb9bc49366ad37be)

---

## Q0. What do the two Notion seed pages say, and what sources do they cite?

### Takeaway
Both seed pages loaded without errors through the Notion MCP. N1 (written mostly in Vietnamese, last edited 2026-11-03) is a conceptual model: pixel to threads to frame, applied to a ❤️ reaction in an Electron/React chat. N2 (English, last edited 2026-11-04) is a reading plan over Chromium source files. Both explicitly say they are **not benchmarks** and **not verified stack traces**.

### Cited Findings
**N1 summary, by section heading**
- *"🧭 Rendering pipeline — Renderer vs Viz"*: Style → Layout → Pre-paint → Paint run on the Renderer Main Thread. The Renderer Compositor Thread layerizes, schedules raster, activates and submits the CompositorFrame. Raster runs on CPU workers or as GPU raster. Viz (usually in the GPU process) aggregates and draws. The page warns that this is an ownership diagram, not a fixed serial schedule, and that "Paint" means recording a display list, not producing pixels. — [N1](https://app.notion.com/p/Chromium-Rendering-Deep-Dive-Pixel-Threads-16-67ms-408c53c1d44c8192abe3d29b4b05de8a)
- *"Q&A — Does Commit → Compositor → Layerization run on the Compositor Thread?"*: the answer given is "Partly": commit crosses the Main→Compositor boundary and **Layerize runs on the Renderer Compositor Thread**. This conflicts with the Blink source; see Q1. — [N1]
- *§1 "Một reaction ❤️ đi từ hover tới màn hình"* (how a ❤️ reaction gets from hover to the screen): an eligible transform/opacity animation lets the compositor reuse content each frame. Morphing an SVG path forces paint and raster. — [N1]
- *§2 "Pixel → Paint → Raster → Tile → Texture"*: RGBA8 is 4 bytes per pixel. A 100×100 CSS px icon at DPR 2 is about 160,000 bytes raw. The page says this is not a VRAM estimate. It also says one DOM node does not equal one layer or one texture, and that layers cost GPU memory and blending. — [N1]
- *§3 "Từng thread làm gì?"* (what each thread does): the compositor thread is a CPU thread. The GPU process is a CPU process that coordinates the GPU. Workers and OffscreenCanvas do not by themselves prove GPU acceleration. — [N1]
- *§4 "CRP và rendering pipeline mỗi frame"* (the critical rendering path and the per-frame pipeline): stages are Animate → Style → Layout → Pre-paint → Paint → Commit → Layerize → Raster/Decode → Activate → Aggregate → Draw, and not every frame runs all of them. "Compositor-friendly ≠ compositor-driven": writing `style.transform` from rAF still needs the main thread on every tick. — [N1]
- *§5 "Frame 16.67ms thực chất là deadline nào?"* (what deadline 16.67ms really is): T = 1000/Hz, which gives 16.67 / 11.11 / 8.33 / 6.94 ms at 60 / 90 / 120 / 144 Hz. The budget is not JS-only, and frames N and N+1 overlap. If main is blocked for 100 ms, rAF stops but an animation the compositor has already taken over can continue. — [N1]
- *§6–§9.6*: CSS/WAAPI transform/opacity is the baseline. `will-change` should not be applied to 100–1000 messages. The pages cover the rAF vs WAAPI split, Canvas/WebGL/WebGPU, three Worker/OffscreenCanvas architectures, and a message protocol. They suggest a diagnostic: block main deliberately and observe that eligible CSS/WAAPI keeps animating while rAF stalls. — [N1]

**N2 summary, by section heading**
- *"0 — Start here"*: there are three paths (CSS/WAAPI, Canvas 2D, WebGL), not three animation engines. rAF only schedules JS callbacks; it is not a renderer. — [N2](https://app.notion.com/p/Chromium-Animation-Internals-Source-Map-12-Session-Reading-Guide-40ec53c1d44c81babb9bc49366ad37be)
- *"1 — Architecture first"*: BeginFrame does not guarantee a presented frame, and a compositor-only frame need not run style, layout or paint. — [N2]
- *"2 — Blink CSS & WAAPI source map"*: trace exercise A is CSS hover → eligibility → `Animation::PreCommit` → cc tick → property tree → Viz. Exercise B is animating `width`/`left`. The page warns: "Do not assert all transform animations are compositor-only." — [N2]
- *"5 — Compositor, tiles, raster, Viz"*: there are two frame types: (1) a frame that needs a main update (BeginMainFrame → … → commit → raster/activate → submit) and (2) a compositor-only impl tick. The page says "Never equate cc compositor with Viz compositor or GPU process." — [N2]
- *"6 — Resource management"*, *"7 — 12-session plan"*, *"8 — benchmark design"* (p50/p95/p99 frame times, missed frames, GPU submissions, memory), *"9 — Investigation template"*: findings are labelled documented, source-confirmed or measured. — [N2]

**Every Chromium source path cited by N2** (all `chromium.googlesource.com/chromium/src/+/HEAD/...`):
`docs/how_cc_works.md`, `docs/life_of_a_frame.md`, `third_party/blink/renderer/`, `components/viz/service/display/display.cc`, `third_party/blink/renderer/core/animation/README.md`, `.../core/animation/css/css_animations.cc`, `.../core/animation/animation.cc`, `.../core/animation/document_animations.cc`, `.../core/animation/animation_effect.cc`, `.../core/animation/keyframe_effect.cc`, `.../core/animation/compositor_animations.cc`, `.../core/animation/document_timeline.cc`, `cc/animation/README.md`, `cc/animation/animation_host.cc`, `third_party/blink/renderer/modules/canvas/README.md`, `.../core/html/canvas/html_canvas_element.cc`, `.../modules/canvas/canvas2d/base_rendering_context_2d.cc`, `.../modules/canvas/canvas2d/canvas_rendering_context_2d.cc`, `.../modules/canvas/offscreencanvas/`, `.../platform/graphics/canvas_2d_resource_provider.cc`, `.../platform/graphics/canvas_resource.cc`, `.../platform/graphics/canvas_hibernation_handler.cc`, `.../core/html/canvas/canvas_resource_tracker.cc`, `.../core/dom/scripted_animation_controller.cc`, `.../modules/webgl/`, `.../modules/webgl/webgl_rendering_context_base.cc`, `.../modules/webgl/webgl_texture.cc`, `.../platform/graphics/gpu/drawing_buffer.cc`, `.../platform/graphics/gpu/`, `gpu/command_buffer/client/`, `gpu/command_buffer/service/`, `docs/gpu/sync_token_internals.md`, `cc/trees/layer_tree_host_impl.cc`, `cc/tiles/tile_manager.cc`, `cc/tiles/gpu_image_decode_cache.cc`, `third_party/blink/renderer/platform/graphics/paint/`, `components/viz/service/display/`, `components/viz/service/display/skia_renderer.cc`, `components/viz/service/display/surface_aggregator.cc`, `docs/memory/`, `docs/memory-infra/probe-gpu.md`, `docs/memory-infra/probe-cc.md`, `docs/memory-infra/`; plus ANGLE `chromium.googlesource.com/angle/angle/+/HEAD/README.md`. — [N2]

**External links cited by N1 and N2**: [RenderingNG architecture](https://developer.chrome.com/docs/chromium/renderingng-architecture), [RenderingNG overview](https://developer.chrome.com/docs/chromium/renderingng), [RenderingNG data structures](https://developer.chrome.com/docs/chromium/renderingng-data-structures), [How cc Works](https://chromium.googlesource.com/chromium/src/+/main/docs/how_cc_works.md), [Inside the browser pt 3](https://developer.chrome.com/blog/inside-browser-part3), [MDN animation performance](https://developer.mozilla.org/en-US/docs/Web/Performance/Guides/Animation_performance_and_frame_rate), [web.dev animations guide](https://web.dev/articles/animations-guide), [MDN rAF](https://developer.mozilla.org/en-US/docs/Web/API/Window/requestAnimationFrame), [web.dev rendering performance](https://web.dev/articles/rendering-performance), [DevTools Performance reference](https://developer.chrome.com/docs/devtools/performance/reference), [DevTools rendering diagnostics](https://developer.chrome.com/docs/devtools/rendering/performance), [DevTools Performance](https://developer.chrome.com/docs/devtools/performance), [MDN Using CSS animations](https://developer.mozilla.org/en-US/docs/Web/CSS/Guides/Animations/Using), [MDN animation-fill-mode](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/animation-fill-mode), [MDN WAAPI](https://developer.mozilla.org/en-US/docs/Web/API/Web_Animations_API/Using_the_Web_Animations_API), [MDN keyframe formats](https://developer.mozilla.org/en-US/docs/Web/API/Web_Animations_API/Keyframe_Formats), [web.dev layout thrashing](https://web.dev/articles/avoid-large-complex-layouts-and-layout-thrashing), [MDN getContext](https://developer.mozilla.org/en-US/docs/Web/API/HTMLCanvasElement/getContext), [MDN optimizing canvas](https://developer.mozilla.org/en-US/docs/Web/API/Canvas_API/Tutorial/Optimizing_canvas), [web.dev device-pixel-content-box](https://web.dev/articles/device-pixel-content-box), [MDN Web Workers](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Using_web_workers), [web.dev OffscreenCanvas](https://web.dev/articles/offscreen-canvas), [MDN transferFromImageBitmap](https://developer.mozilla.org/en-US/docs/Web/API/ImageBitmapRenderingContext/transferFromImageBitmap), [MDN transferToImageBitmap](https://developer.mozilla.org/en-US/docs/Web/API/OffscreenCanvas/transferToImageBitmap), [MDN transferControlToOffscreen](https://developer.mozilla.org/en-US/docs/Web/API/HTMLCanvasElement/transferControlToOffscreen), [MDN Transferable objects](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Transferable_objects), [MDN worker rAF](https://developer.mozilla.org/en-US/docs/Web/API/DedicatedWorkerGlobalScope/requestAnimationFrame), [Skia docs](https://skia.org/docs/user/), [Perfetto UI](https://ui.perfetto.dev/). They also link these sibling Notion pages: 00 Animation 101, 00B SVG vs Lottie, 01 Choosing technology, 02 Renderer trade-offs, 03 Playback architecture & QA, 04 Benchmark method, MVP v1.1 requirements, 00 Frame Lifecycle C++ trace, 01 CSS & WAAPI call paths, and the Animation Technology Map. — [N1], [N2]

### Inferences
- The seed pages agree with the primary sources on almost everything. The one substantive conflict is **where layerization runs** (Q1). N1's "Layerize runs on the Renderer Compositor Thread" follows the RenderingNG docs. The Blink source puts the compositing algorithm in Blink's `PaintArtifactCompositor`, which is main-thread code.

### Gaps
- I did not read the sibling Notion pages, such as "00 — Chromium Frame Lifecycle: Real C++ Execution Trace". They may contain more claims that need checking.

---

## Q1. RenderingNG stages: which thread or process runs each one?

### Takeaway
The main thread runs animate, style, layout, pre-paint and paint. Commit copies property trees and display lists to the compositor (impl) thread. The compositor thread can also run animate and scroll on its own, and it handles activation and frame submission. Raster tasks are coordinated from compositor helpers and executed in Viz (GPU raster), with CPU fallback. Viz's display compositor thread aggregates, and the Viz GPU main thread draws and swaps.

### Cited Findings
- Stage list: animate, style, layout, pre-paint, scroll, paint, commit, layerize, raster/decode/paint worklets, activate, aggregate, draw. "Animate and scroll can occur in both the main thread and the compositor." — [RNG-ARCH](https://developer.chrome.com/docs/chromium/renderingng-architecture)
- Commit means to "copy property trees and the display list to the compositor thread". The compositor thread "processes input events, performs scrolling and animations of web content" and "computes optimal layerization". — [RNG-ARCH]
- Compositor helper threads "execute image decode tasks, paint worklets and fallback raster" and "coordinate Viz raster tasks". The Viz GPU main thread "rasters display lists and video frames into GPU texture tiles" and "draws compositor frames to the screen". The Viz display compositor thread "aggregates and optimizes compositing from each render process" and runs on its own thread "because it needs to be responsive at all times". — [RNG-ARCH]
- "Even if a main thread rendering update is happening, scroll and animation can run in parallel." Some visual effects "can skip layout, pre-paint and paint" and "run entirely on the compositor thread". — [RNG-ARCH]
- **[src] Layerization is implemented in Blink.** The "Blink compositing algorithm" takes `PaintArtifact` as input and outputs a list of `cc::Layer`s and `cc::PropertyTree`s. It walks `PaintChunk`s and allocates a new `cc::Layer` only when a chunk needs a foreign layer, has incompatible direct compositing reasons, or overlaps an earlier layer it cannot merge with. The worst case is O(n²) in paint chunks. — [platform/graphics/compositing/README.md](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/platform/graphics/compositing/README.md)
- Commit, at the cc level: "the main thread copies its own version of layertree onto the pending tree … The main thread is blocked during the copying process." Raster "may occur asynchronously on separate threads, or even another process (OOP-R)". Activation pushes the pending tree to the active tree. The impl thread can also change the active tree directly for its own scroll and animation updates. — [LoF](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/life_of_a_frame.md)
- After the renderer submits: AggregateSurfaces runs in the Display Compositor. Draw records SkiaRenderer DDLs (Deferred Display Lists). RequestSwap, SyncToken waits, a queueing delay on the GPU main thread (`gpu::Scheduler` is cooperative and "can't preempt the current task"), GPU draw, Swap and Presentation follow. — [LoF]
- Trace instrumentation: `PipelineReporter` stages are BeginImplFrameToSendBeginMainFrame, SendBeginMainFrameToCommit, Commit, EndCommitToActivation, Activation, EndActivateToSubmitCompositorFrame and SubmitCompositorFrameToPresentationCompositorFrame. The last one splits into SubmitToReceive, ReceiveToStartDraw, StartDrawToSwapStart, Swap and SwapEndToPresentation. — [LoF]
- Rendering is pipelined across frames: frame #2 can be in SendBeginMainFrameToCommit while frame #1 is submitted. Two PipelineReporters can also end together, presenting a combined update. — [LoF]
- Background on cc's pending/active trees, tiles and the scheduler: [How cc Works](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/how_cc_works.md); entry point for impl-side draw: [cc/trees/layer_tree_host_impl.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/cc/trees/layer_tree_host_impl.cc).

| Stage | Where it runs (sources above) |
|---|---|
| Animate | Main (Blink `DocumentAnimations`) **and/or** compositor (`cc::AnimationHost`) |
| Style, Layout, Pre-paint, Paint (record) | Renderer main thread |
| Scroll | Compositor (threaded scrolling) or main |
| Commit | Main → impl; main is blocked during the copy |
| Layerize | **Disputed**: the RenderingNG doc says compositor; Blink source (`PaintArtifactCompositor`) runs it in Blink before commit, see Inferences |
| Raster / decode / paint worklets | Compositor helper (worker) threads coordinate; GPU raster runs on the Viz GPU main thread; CPU fallback on workers |
| Activate | Compositor (impl) thread |
| Submit CompositorFrame | Compositor thread → Viz |
| Aggregate | Viz display compositor thread (GPU process on desktop) |
| Draw / Swap | Viz GPU main thread → GPU hardware → OS compositor |

### Inferences
- [inferred] The RenderingNG page lists "layerize" after "commit" and attributes it to the compositor. The Blink source shows layerization as a Blink-side algorithm whose output (cc::Layers plus property trees) is then committed. In practice, layerization cost shows up on the **main thread** in traces. Treat the RenderingNG ordering as conceptual. N1's Q&A inherits this ambiguity. I did not find a source that says layerization has moved to the impl thread.
- [inferred] For a chat UI, a long React commit only blocks frames that need main-thread work. Impl-only animations and threaded scrolling keep producing frames, as the "partial update" frames in Q2 show.

### Gaps
- I did not fetch the "Life of a Pixel" slides/video. Its current URL (a Google Slides deck linked from chromium.org) was not verified in this session.
- I did not verify which helper threads Electron 44+ uses for GPU raster versus OOP-R on each OS.

---

## Q2. BeginFrame, vsync, frame deadlines, and what happens when a deadline is missed

### Takeaway
On each vsync, Viz sends a `BeginFrameArgs` with `frame_time`, `interval` and `deadline`. The cc `Scheduler` subtracts its estimated draw time and a 1 ms fudge factor to get the impl-frame deadline. If the main-thread update or activation is not ready by then, cc draws the existing active tree plus impl-side animation and scroll updates. That frame is "partially presented". If nothing new is produced, the frame is dropped. At 120 Hz the interval is 8.33 ms, so the same fixed overheads take twice the share of the budget.

### Cited Findings
- "BeginImplFrame starts a compositor frame (with each vsync) that will wait up until a deadline for a BeginMainFrame plus activation to complete before it times out and draws any asynchronous animation and scroll/pinch updates." — [LoF](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/life_of_a_frame.md)
- If there is no main-thread damage, BeginMainFrame, the main-thread updates and commit are skipped (`SchedulerStateMachine::ShouldSendBeginMainFrame()`). — [LoF]
- "The deadline for compositor frame submission is provided by the GPU process (`Scheduler::BeginImplFrameWithDeadline()`)." — [LoF]
- If raster cannot finish before the deadline, activation is skipped and the pipeline "proceed[s] … with whatever is already in the active tree". If an update misses the deadline, "the pipeline will proceed to submit with the existing active tree without said update. This is a possible source of a dropped frame." — [LoF]
- **[src]** `args.deadline = args.frame_time + args.interval;` sets the nominal deadline at one interval. `BeginImplFrameWithDeadline` then subtracts `compositor_timing_history_->DrawDurationEstimate()` and `kDeadlineFudgeFactor = base::Microseconds(1000)`. A `MISSED` BeginFrame whose deadline is already past is skipped, which sets `skipped_last_frame_missed_exceeded_deadline_`. — [SCHED](https://chromium.googlesource.com/chromium/src/+/HEAD/cc/scheduler/scheduler.cc)
- **[src]** Deadline modes in `ScheduleBeginImplFrameDeadline()`:
  - `NONE`: synchronous compositor, or outside a BeginFrame.
  - `BLOCKED`: waiting on main or pipeline.
  - `LATE`: deadline = frame_time + interval. Used when "waiting for a commit without needing active tree draw". It sends an early `DidNotProduceFrame(kNoDamage)` if no new active tree is likely.
  - `REGULAR`: "We are animating the active tree but we're also waiting for commit". Uses the adjusted args.deadline.
  - `IMMEDIATE`: draw now.
  - `WAIT_FOR_SCROLL`: frame_time + interval × `scroll_deadline_ratio`.
  
  — [SCHED]
- After a timeout, Viz's DisplayScheduler "will still draw if any client has submitted a new CompositorFrame". — [LoF]
- **[src]** "A `partial update` frame contains updates from a compositor frame, but misses the update from the main-thread for the same vsync. However, it is still possible for such a `partial update` frame to contain new update from an earlier main-thread." — [cc/metrics/frame_info.h (pinned rev)](https://chromium.googlesource.com/chromium/src/+/200316fcab7faa3ae07042edf6ff9c4add2d5761/cc/metrics/frame_info.h)
- DevTools' frames track colours frames as successfully rendered, **partially presented** (yellow) or **dropped** (red). — [DevTools: Discover issues with rendering performance](https://developer.chrome.com/docs/devtools/rendering/performance)
- "Animation frames aren't all-or-nothing": a frame can contain stale content and new updates at the same time. — [web.dev: Towards an animation smoothness metric](https://web.dev/articles/smoothness)
- Sources disagree on whether partial frames count as dropped. One graphics-dev post says `STATE_PRESENTED_PARTIAL` frames do not appear in dropped-frame alerts. A reply says many partial frames with only impl-side updates still count as DROPPED in PercentDroppedFrames. — [graphics-dev thread](https://groups.google.com/a/chromium.org/g/graphics-dev/c/vab1W1gP-iw). Debugging guide: [docs/speed/debug-janks.md](https://chromium.googlesource.com/chromium/src/+/cff8ad5/docs/speed/debug-janks.md)
- Nominal frame budgets: 60 Hz = 16.67 ms, 90 Hz = 11.11 ms, 120 Hz = 8.33 ms, 144 Hz = 6.94 ms. Frame N and frame N+1 overlap across threads, so per-track durations cannot simply be added up. — [N1 §5](https://app.notion.com/p/Chromium-Rendering-Deep-Dive-Pixel-Threads-16-67ms-408c53c1d44c8192abe3d29b4b05de8a)
- rAF callbacks run in Blink's `ScriptedAnimationController` during the main frame. — [core/dom/scripted_animation_controller.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/dom/scripted_animation_controller.cc) (cited by N2 "3")

### Inferences
- [inferred] At 120 Hz the 1 ms fudge factor and the draw-time estimate are fixed costs taken out of an 8.33 ms interval rather than 16.67 ms, so main-thread work gets proportionally less time. Main-thread animations (rAF, or non-composited CSS) therefore fall back to "partial" frames much more easily at 120 Hz. Impl-only animations are affected far less.
- [inferred] For the chat: if a 30 ms React commit coincides with a composited ❤️ scale, the heart keeps animating in partially presented frames while the message list update lands late. A rAF-driven heart would freeze for about 2 frames at 60 Hz, or about 4 frames at 120 Hz.

### Gaps
- I did not read the source for how Viz computes the deadline it sends (`components/viz/service/frame_sinks/begin_frame_source.cc`, DisplayScheduler) or for variable-refresh-rate behaviour.
- `frame_info.h` was read at a pinned older revision found through search, not at HEAD.

---

## Q3. Blink animations vs cc animations; composited properties; FailureReason

### Takeaway
Blink's `Animation`/`KeyframeEffect` is the authoritative main-thread engine. For each pending animation, `CheckCanStartAnimationOnCompositor` returns a bitmask of `FailureReason`s. If the mask is empty, `Animation::PreCommit` creates a `cc::Animation` with `KeyframeModel`s. The models are pushed to the impl thread at commit, ticked by `cc::AnimationHost`, and mutate property-tree nodes. At HEAD the compositable set is transform, translate, rotate, scale, opacity, filter (only filters that do not move pixels) and backdrop-filter. `background-color` and `clip-path` are also compositable through *native paint worklets* (`CompositeClipPathAnimation` is `stable`). CSS custom properties are compositable only when a CSS Paint worklet consumes them.

### Cited Findings
- **[src]** Blink README: "A subset of style properties (currently transform, opacity, filter, and backdrop-filter) can be mutated on the compositor thread." It also says changing playback rate, start time or effect "adds the animation back on to the pending list and causes the compositor animation to be cancelled and a new one to be started". — [BLINKANIM](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/animation/README.md)
- **[src]** `kCompositableProperties = {kBackdropFilter, kFilter, kOpacity, kRotate, kScale, kTransform, kTranslate, kBackgroundColor, kClipPath}`. The code comments that the last two "are native paint worklet properties and compositor support hinges on having a corresponding paint image generator" (`GetBackgroundColorPaintImageGenerator`, `GetClipPathPaintImageGenerator`). — [CA.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/animation/compositor_animations.cc)
- **[src]** By default only one native-paint-worklet property can be composited per animation. `ConcurrentNativePaintWorklets` (status `experimental`) lifts that limit. — [CA.cc]; [runtime_enabled_features.json5](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/platform/runtime/runtime_enabled_features.json5)
- **[src]** `CompositeClipPathAnimation` has status `stable` in runtime_enabled_features.json5. I found no `CompositeBGColorAnimation` entry there at HEAD. A Chromium commit earlier made it "experimental" ([commit 83a85a2](https://chromium.googlesource.com/chromium/src/+/83a85a2e4d6e07e13d41252de9c8471ebfc0a437)), but its current shipping state is unconfirmed (see Gaps). — [runtime_enabled_features.json5]
- **[src]** Per-property rules in `CheckCanStartEffectOnCompositor`:
  - `filter` keyframes that `HasFilterThatMovesPixels()` (e.g. blur, drop-shadow) set `kFilterRelatedPropertyMayMovePixels`.
  - `backdrop-filter` is allowed even with pixel-moving filters, but reference filters (`url(#…)`) are not.
  - A custom property (`kVariable`) is allowed only if a CSS Paint image uses it, and all its keyframes must have the same value type (`kMixedKeyframeValueTypes`).
  - Any other property → `kUnsupportedCSSProperty`.
  
  — [CA.cc]
- **[src]** Element-level checks in `CheckCanStartElementOnCompositor`:
  - `ShouldForceReduceMotion()`, accelerated compositing disabled in Settings, or threaded animation disabled → `kAcceleratedAnimationsDisabled`.
  - A fragmented layout object (multicol/pagination) → `kTargetHasInvalidCompositingState`.
  - No direct compositing reasons on the transform/scale/rotate/translate/effect/filter paint property nodes when the model `RequiresPropertyNode()` → `kTargetHasInvalidCompositingState`.
  - A subtree with `will-change: contents` → `kTargetHasInvalidCompositingState`.
  - Transform on a non-transformable box (e.g. a non-replaced inline) → `kTransformRelatedPropertyCannotBeAcceleratedOnTarget`.
  - A descendant inheriting the animated value → `kUnsupportedInheritance`.
  - Keyframes with only static values → `kAnimationHasNoVisibleChange`.
  
  — [CA.cc]
- **[src]** The full `FailureReason` enum (bit flags, used for UMA):

| Flag | Bit |
|---|---|
| `kNoFailure` | 0 |
| `kAcceleratedAnimationsDisabled` | 1<<0 |
| `kEffectSuppressedByDevtools` | 1<<1 |
| `kInvalidAnimationOrEffect` | 1<<2 |
| `kEffectHasUnsupportedTimingParameters` | 1<<3 |
| `kEffectHasNonReplaceCompositeMode` | 1<<4 |
| `kTargetHasInvalidCompositingState` | 1<<5 |
| `kTargetHasIncompatibleAnimations` | 1<<6 |
| `kTargetHasCSSOffset` | 1<<7 |
| `kObsoleteTargetHasMultipleTransformProperties` | 1<<8 |
| `kObsoleteAnimationAffectsNonCSSProperties` | 1<<9 |
| `kTransformRelatedPropertyCannotBeAcceleratedOnTarget` | 1<<10 |
| `kFilterRelatedPropertyMayMovePixels` | 1<<12 |
| `kUnsupportedCSSProperty` | 1<<13 |
| `kObsoleteMultipleTransformAnimationsOnSameTarget` | 1<<14 |
| `kMixedKeyframeValueTypes` | 1<<15 |
| `kTimelineSourceHasInvalidCompositingState` | 1<<16 |
| `kAnimationHasNoVisibleChange` | 1<<17 |
| `kAffectsImportantProperty` | 1<<18 |
| `kSVGTargetHasIndependentTransformProperty` | 1<<19 |
| `kEffectHasNonReplaceIterationCompositeMode` | 1<<20 |
| `kUnsupportedInheritance` | 1<<21 |
| `kFailureReasonCount` | 22 |
| `kUnchecked` | sentinel |

  Notes from the enum comments: `kEffectHasNonReplaceCompositeMode` exists because the compositor supports only the `replace` composite mode, so `composite: add`/`accumulate` fall back to the main thread. Multiple transform-related animations are allowed when they target different properties (rotate vs scale), which is why the two "multiple transform" flags are obsolete. — [CA.h](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/animation/compositor_animations.h)
- **[src]** `CancelIncompatibleAnimationsOnCompositor` / `HasIncompatibleAnimations`: a new animation that affects the same compositable property as an existing animation on the same target makes them incompatible (`kTargetHasIncompatibleAnimations`). — [CA.cc]
- **[src]** cc side. `cc::Animation` "has a copy on the impl thread". `KeyframeModel` holds the curve and run state needed to "play" (interpolate) for a given time. `KeyframeEffect` groups the KeyframeModels for one target. `ElementAnimations` is the single per-target aggregate. `AnimationHost` keeps the list of ticking animations and ticks them. cc `AnimationTimeline`s only hold and sync animations and "do not participate in the ticking process". Classes sync through `PushPropertiesTo`. — [CCANIM](https://chromium.googlesource.com/chromium/src/+/HEAD/cc/animation/README.md); [cc/animation/animation_host.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/cc/animation/animation_host.cc)
- **[src]** Why only certain properties: "cc::Layers are just textures which are reused … limited to animating properties that do not cause content to be redrawn … we cannot animate layer width as changing the width could modify layout." — [CCANIM]
- **[src]** Lifetime of a composited animation:
  1. A style change triggers BeginMainFrame through `ScheduleVisualUpdate`.
  2. `DocumentAnimations::UpdateAnimations` calls `Animation::PreCommit`, which runs `CreateCompositorAnimation` and `StartAnimationOnCompositor`.
  3. `AnimationHost::RegisterAnimationForElement` creates `ElementAnimations`.
  4. During commit, `LayerTreeHostImpl::FinishCommit` → `LayerTreeImpl::PullPropertiesFrom` → `AnimationTimeline::PushAttachedAnimationsToImplThread` creates the impl `cc::Animation`.
  5. `cc::Animation::Tick` updates the pending property tree nodes.
  6. `AnimationHost::ActivateAnimations` runs on activation, after which ticks update the active tree.
  
  — [CCANIM]
- Main-thread counterparts: [animation.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/animation/animation.cc), [keyframe_effect.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/animation/keyframe_effect.cc), [document_animations.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/animation/document_animations.cc), [css/css_animations.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/animation/css/css_animations.cc) (all listed in N2 "2").
- Chrome's developer blog says the default hardware-accelerated properties "only include `opacity`, `filter`, and `transform`" and that "`background-color` and `clip-path` will soon join the list". It says SVG animations are accelerated by default "as of Chromium 89". The post is undated. — [developer.chrome.com: Updates in hardware-accelerated animation capabilities](https://developer.chrome.com/blog/hardware-accelerated-animations)
- **Out of date:** web.dev says "Today there are only two properties for which that is true - `transform`s and `opacity`". The source now also composites filter, backdrop-filter, the individual transform properties, and clip-path (and possibly background-color) through paint worklets. — [web.dev stick-to-compositor](https://web.dev/articles/stick-to-compositor-only-properties-and-manage-layer-count) vs [CA.cc]

### Inferences
- [inferred] For a ❤️ reaction:
  - `transform: scale()` / `scale:` plus `opacity` with `composite: replace`, on an atomic inline (`display:inline-block`, as N1 does), with no `!important` override and no `offset-*` → compositable.
  - `filter: drop-shadow()` or `blur()` keyframes → main thread (`kFilterRelatedPropertyMayMovePixels`).
  - Animating `background-color` on the bubble → may be composited through a paint worklet, but this depends on the build.
- [inferred] Use DevTools' Animations/Performance "compositing failed" reasons (N1 §9.6 mentions "animation compositing failures"). They map onto these flags, so you can check eligibility for the exact Electron build instead of assuming it.

### Gaps
- I could not confirm which Chrome milestone shipped composited `background-color` or composited `clip-path` animations by default. Chrome Status was not fetched, and the flag lookup is inconclusive for background-color.
- I did not check whether `kSVGTargetHasIndependentTransformProperty` still blocks SVG `scale:` / `rotate:` at HEAD beyond the enum comment.

---

## Q4. Compositing triggers, layer promotion, layer explosion, squashing

### Takeaway
Since CompositeAfterPaint ("CAP"), Blink decides layers *after* paint. It merges paint chunks into as few `cc::Layer`s as possible and creates separate layers only for direct compositing reasons, foreign layers (video, canvas, WebGL) or unmergeable overlap. The current reason list includes 3D transforms, active composited animations, `will-change` on transform/opacity/filter/etc., fixed position, backface-visibility, and overlap. Every layer costs GPU memory and upload bandwidth. The old "layer squashing" logic belongs to the replaced pre-CAP world ("SPv1"); CAP's merge-or-overlap algorithm does that job now.

### Cited Findings
- **[src]** The compositing README "explains the CAP world as it develops, not the SPv1 world it replaces". A new `cc::Layer` is created only for (1) a foreign layer, (2) incompatible direct compositing reasons, or (3) overlap with an earlier layer it can't merge with. Composited video and 2D/3D canvas are foreign layers. — [compositing/README.md](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/platform/graphics/compositing/README.md)
- **[src]** Reasons in `CompositingReason`: `k3DTransform`; `kActiveTransformAnimation`, `kActiveScaleAnimation`, `kActiveRotateAnimation`, `kActiveTranslateAnimation`, `kActiveOpacityAnimation`, `kActiveFilterAnimation`, `kActiveBackdropFilterAnimation`; `kFixedPosition`; `kWillChangeTransform`, `kWillChangeScale`, `kWillChangeRotate`, `kWillChangeTranslate`, `kWillChangeOpacity`, `kWillChangeFilter`, `kWillChangeBackdropFilter`, `kWillChangeClipPath`, `kWillChangeMixBlendMode`, `kWillChangeMask`, `kWillChangeOther`; `kOverlap`; `kBackfaceVisibilityHidden`; and others. — [compositing_reasons.h](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/platform/graphics/compositing_reasons.h)
- **[src]** A composited animation requires its target's paint property node to have direct compositing reasons, otherwise `kTargetHasInvalidCompositingState`. Animation and compositing decisions are therefore linked. — [CA.cc]
- "Every layer you create requires memory and management, and that's not free". Layer textures must be uploaded to the GPU. The article warns "Do not promote elements unnecessarily", calls `* { will-change: transform; transform: translateZ(0); }` a way of promoting the whole page, and says costs can outweigh the benefit on low-memory devices. It recommends `will-change: transform`, with `translateZ(0)` as a legacy fallback. — [web.dev](https://web.dev/articles/stick-to-compositor-only-properties-and-manage-layer-count)
- Raw cost model: RGBA8 is about width × height × 4 bytes per surface, more with DPR, multiple buffering and caches. Do not double-count shared GPU memory. — [N1 §2](https://app.notion.com/p/Chromium-Rendering-Deep-Dive-Pixel-Threads-16-67ms-408c53c1d44c8192abe3d29b4b05de8a), [N2 "6"](https://app.notion.com/p/Chromium-Animation-Internals-Source-Map-12-Session-Reading-Guide-40ec53c1d44c81babb9bc49366ad37be); tools: [cc MemoryInfra probe](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/memory-infra/probe-cc.md), [GPU probe](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/memory-infra/probe-gpu.md)

### Inferences
- [inferred] Layer explosion now mostly comes from **overlap**. Once a message bubble gets a direct reason (e.g. `will-change: transform`), later-painted content that overlaps it and cannot merge forces extra layers (`kOverlap`). In a scrolling list of 1000 messages, a `will-change` on every row makes per-row layers and per-row tiles. Add `will-change` only during hover or animation, as N1 §6/§9.1 advises.
- [inferred] "Layer squashing", as described in older articles (pre-2021 Chrome), is out of date terminology for Chromium. Its source was not checked in this session.

### Gaps
- I did not fetch a primary source for when CompositeAfterPaint shipped (generally cited as M94, unverified here), or for the old squashing design doc.
- I did not read `PaintArtifactCompositor` itself (`platform/graphics/compositing/paint_artifact_compositor.cc`), which has layer-count limits and sparsity heuristics.

---

## Q5. Which properties trigger layout, paint, or composite only?

### Takeaway
Geometry properties (`width`/`height`/`top`/`left`/`margin`/`padding`/font metrics) trigger Style → Layout → Paint → Composite. Visual properties that do not change geometry (`color`, `background-color` when not a paint worklet, `box-shadow`, `border-radius`, SVG `d`) trigger Paint and raster. Only the compositable set from Q3 can be composite-only, and only when eligible.

### Cited Findings
- Change matrix: geometry/layout → Style → Layout → Paint/Raster → Composite (`width`, `left`, `margin`); painted content → Paint/Raster → Composite (SVG path morph); eligible transform/opacity → compositor animation plus draw, reusing textures. — [N1 §4](https://app.notion.com/p/Chromium-Rendering-Deep-Dive-Pixel-Threads-16-67ms-408c53c1d44c8192abe3d29b4b05de8a)
- Changing transform or opacity lets the browser skip layout and paint. — [web.dev stick-to-compositor](https://web.dev/articles/stick-to-compositor-only-properties-and-manage-layer-count); [web.dev animations guide](https://web.dev/articles/animations-guide)
- "We cannot animate layer width as changing the width could modify layout - which then requires redrawing." — [CCANIM](https://chromium.googlesource.com/chromium/src/+/HEAD/cc/animation/README.md)
- Reading geometry after writing styles forces synchronous style and layout (layout thrashing). Batch reads before writes. — [web.dev layout thrashing](https://web.dev/articles/avoid-large-complex-layouts-and-layout-thrashing) (cited in N1 §9.2)
- Even composite-only work costs GPU fill, blending and memory. Large scale changes can force re-raster at a new resolution. — [N1 §2, §9.1]

### Inferences
- [inferred] For an exhaustive per-property list, the commonly cited csstriggers.com table is from about 2016 and predates RenderingNG/CAP, so it is likely stale. The reliable test is the DevTools Performance trace plus the compositing-failure reasons.

### Gaps
- I found no maintained, Chromium-authoritative per-property trigger table for late 2026.

---

## Q6. Scroll-driven animations and View Transitions: implementation and compositor status

### Takeaway
Scroll-driven animations use Blink `ScrollTimeline`/`ViewTimeline` with progress-based time. They can run on the compositor, driven by the compositor's scroll offset, when the properties are compositable **and** the scroll container is composited (otherwise `kTimelineSourceHasInvalidCompositingState`). View Transitions capture the old state as a Viz-cached render pass and the new state as a live render pass. They render them through a `::view-transition` pseudo-element tree and animate it with ordinary CSS animations, which follow the normal compositor eligibility rules.

### Cited Findings
- **[src]** Blink supports document and scroll timelines. "Scroll timelines are progress based and measure the passage of time as a percentage." An animation can be "driven by an AnimationClock, or a ScrollTimeline that converts a scroll position" into time. — [BLINKANIM](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/animation/README.md)
- **[src]** `kTimelineSourceHasInvalidCompositingState` covers "cases where the scroll timeline source is not composited". A scroll-driven animation on a non-composited scroller falls back to the main thread. — [CA.h](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/animation/compositor_animations.h)
- The scroll-driven animations API "tries to use as few main thread resources as possible". In the case study, the CSS version "is completely unaffected by the heavy JavaScript work". Performance gains are "available from Chrome 116". Support listed: Chrome 115, Edge 115, Firefox 159, Safari 26. — [developer.chrome.com scroll-animation performance case study](https://developer.chrome.com/blog/scroll-animation-performance-case-study)
- **[src]** View Transition snapshots are tagged with `ViewTransitionElementResourceId`. "Live" means a render pass generated in the current frame. "Cached" means "a cached copy of a render pass saved in the Viz process". At prepare, `old_snapshot_id` tags the old DOM and Viz saves a cached copy asynchronously. At start, `new_snapshot_id` is a live snapshot for `::view-transition-new`. The `::view-transition` root "provides a shared stacking context for painting pseudo-elements". — [core/view_transition/README.md](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/view_transition/README.md)
- "The DOM gets updated while rendering is suppressed." "The transitions are powered by CSS Animations." Same-document view transitions shipped in Chrome 111 and cross-document in Chrome 126. — [developer.chrome.com View Transitions](https://developer.chrome.com/docs/web-platform/view-transitions)

### Inferences
- [inferred] The default UA view-transition animations (cross-fade with opacity, group transform/width/height) mix compositable properties (opacity, transform) with layout-affecting ones (`width`/`height` on `::view-transition-group`). So size-changing groups likely tick on the main thread while fades composite. Verify in a trace.
- [inferred] For a chat message list, a `view-timeline` reveal using `opacity`/`transform` inside a composited scroller (most overflow scrollers are composited on high-DPI desktop) should stay off the main thread. Pixel-moving filters would not.
- [inferred] Rendering is suppressed during the capture phase, so a long `startViewTransition` update callback blocks visual updates, including impl-only ones, for that period.

### Gaps
- I did not find a primary source stating which properties of the UA view-transition animations are composited, or the exact conditions under which a scroller is "composited" in 2026.
- The case study page is undated and its measurements are screenshots only.

---

## Q7. Electron vs Tauri: what stays compositor-only?

### Takeaway
Electron ships a pinned Chromium (Electron 44.x ≈ Chromium 152 per secondary sources), so everything above applies deterministically to the Electron build you ship. Tauri uses Chromium only on Windows (WebView2, evergreen) and Android. On macOS and iOS (WKWebView) and Linux (WebKitGTK) none of the Blink/cc rules apply. WebKit has its own compositor and accelerated-property rules, so compositor-only behaviour must be re-verified per platform.

### Cited Findings
- Tauri engines:
  - Windows: WebView2, "based on Microsoft Edge and Chromium". It self-updates, so you are "guaranteed a relatively recent chromium build on all Windows targets".
  - Android: system WebView; "the runtime version depends on the device's currently selected WebView provider".
  - macOS: WKWebView, "updated with the regular OS updates".
  - Linux: webkit2gtk, with versions varying by distro (e.g. webkitgtk 2.36 on Ubuntu 22.04).
  
  — [Tauri webview versions](https://v2.tauri.app/reference/webview-versions/)
- Electron follows Chromium's cadence, roughly one major every 8 weeks, on even-numbered Chromium majors. — [Electron timelines](https://electronjs.org/de/docs/latest/tutorial/electron-timelines)
- Electron versions: 42.4.0 ships Chromium 148.0.7778.254. — [releases.electronjs.org v42.4.0](https://releases.electronjs.org/release/v42.4.0). A 47.0.0 nightly (2026-11-06) is on Chromium 159. — [releases.electronjs.org](https://releases.electronjs.org/). Two secondary sources say 44.7.0 ships Chromium 152.0.7977.130 and 45.0.0-beta.1 ships Chromium 156 ([tech-insider.org](https://tech-insider.org/electron-44-7-0-chromium-152-node-24-2026/); [gitclear v44.0.0](https://www.gitclear.com/open_repos/electron/electron/release/v44.0.0)), but they give conflicting release dates. Treat them as unverified.
- Compositor eligibility depends on runtime flags and settings: `GetAcceleratedCompositingEnabled()`, `IsThreadedAnimationEnabled()` and forced reduced motion all set `kAcceleratedAnimationsDisabled`. Paint-worklet properties depend on feature status (`CompositeClipPathAnimation` stable, `ConcurrentNativePaintWorklets` experimental). — [CA.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/animation/compositor_animations.cc); [runtime_enabled_features.json5](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/platform/runtime/runtime_enabled_features.json5)
- N2 states that source anchors target HEAD and that "exact symbols and branches may change with revisions, feature flags, OS and Electron build". It recommends using the target Electron/Chromium build and verifying versions. — [N2 callout and "8"](https://app.notion.com/p/Chromium-Animation-Internals-Source-Map-12-Session-Reading-Guide-40ec53c1d44c81babb9bc49366ad37be)

### Inferences
- [inferred] Electron: transform, opacity, filter (non-pixel-moving), backdrop-filter, and individual transform properties are compositor-only when eligible. `clip-path` very likely is too (stable flag). `background-color` is uncertain; check `chrome://gpu` and a trace in the shipped build. Electron apps that disable GPU acceleration (`app.disableHardwareAcceleration()`) or run with software compositing would lose GPU raster. Whether threaded animation still runs with software compositing was not verified.
- [inferred] Tauri on Windows behaves like current Edge/Chromium (evergreen, so the flag status can drift under you). On macOS and Linux, Blink's FailureReason, the cc scheduler and paint-worklet compositing do not exist. Plan a WebKit-specific check: WebKit generally accelerates transform/opacity/filter, but that needs its own sources. Treat `clip-path`/`background-color` as main-thread there.
- [inferred] For a React chat targeting both shells, the portable baseline is CSS/WAAPI animating only `transform` + `opacity`, with `will-change` applied only while the animation runs.

### Gaps
- No WebKit or WKWebView primary sources were gathered on which properties WebKit composites. That is outside this Chromium-focused assignment but needed for the Tauri macOS/Linux story.
- I could not authoritatively confirm the current stable Electron major and its Chromium version for Nov 2026. Primary release pages for 44.x/45.x were not fetched.
- I did not check whether WebView2 exposes or diverges in any compositor feature flags from Chrome stable.
