# Chromium animation paths with no per-frame main-thread work, as alternatives to ThorVG-wasm Lottie in a Worker/OffscreenCanvas

Method note: Chromium source links point at `chromium.googlesource.com/.../+/refs/heads/main/...`. I read `main` on 2026-12-08, so the code is Chromium mainline (about M150-153), not a pinned 130-150 tag. Where a version matters I say so. "Inference" means my reading of the code, not a statement in a source. No browser was run, so I have no first-hand measurements.

## Q1. Which CSS animations run on the compositor thread, and what causes fallback to the main thread?

### Takeaway
Animations of `transform`, `opacity`, `translate`/`rotate`/`scale` and (with conditions) `filter` are eligible for the compositor. The eligibility check in Blink has no rejection for `steps()` timing. `background-position` is not on the eligible list, so it needs main-thread style and paint work per frame (inference from the property switch). I found no source that measures a `steps()` + `translate` sprite sheet, so that combination is code-confirmed but not measurement-confirmed.

### Cited Findings
- Blink's compositor-eligibility checker (`CheckCanStartEffectOnCompositor`) has no per-keyframe failure for opacity, transform, rotate, scale or translate. Any other property hits `default: property_not_supported = true`, which maps to `kUnsupportedCSSProperty`. `background-position` is not a listed case. — [compositor_animations.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/core/animation/compositor_animations.cc)
- Properties with extra conditions in the same file:
  - `filter` fails if `HasFilterThatMovesPixels()` (`kFilterRelatedPropertyMayMovePixels`).
  - `backdrop-filter` fails if a keyframe uses a reference filter.
  - `background-color` and `clip-path` are only eligible via a paint-worklet generator.
  - Custom properties are eligible only if used by CSS Paint.
  - Mixed keyframe value types fail (`kMixedKeyframeValueTypes`).
  — [compositor_animations.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/core/animation/compositor_animations.cc)
- Fallback triggers that I read in that file:
  - Iteration composite is not `replace`, or a keyframe composite is not neutral.
  - Subtree has `will-change: contents` (`kTargetHasInvalidCompositingState`).
  - Target has no layout object or is fragmented.
  - The element needs a property node but has no direct compositing reason (`RequiresPropertyNode()`).
  - Accelerated animations are disabled: reduce-motion forced, accelerated compositing off, or threaded animation off (`kAcceleratedAnimationsDisabled`).
  - SVG: SMIL, SVG resource containers, or independent transform properties on SVG targets.
  - Incompatible animations already running on the same target (`HasIncompatibleAnimations`).
  - Timing: playback rate 0, non-zero `end_delay`, zero or invalid iteration count, saturated delay or duration (`kEffectHasUnsupportedTimingParameters`).
  — [compositor_animations.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/core/animation/compositor_animations.cc)
- `steps()`:
  - The timing function is passed to the compositor through `timing.timing_function->CloneToCC()` with no type check, and I found no `steps` rejection in the file.
  - cc supports a steps type: `enum class Type { LINEAR, CUBIC_BEZIER, STEPS }` and a `StepsTimingFunction` class.
  — [compositor_animations.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/core/animation/compositor_animations.cc); [ui/gfx/animation/keyframe/timing_function.h](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/ui/gfx/animation/keyframe/timing_function.h)
- cc's animation framework "supports keyframe based animations of transform lists, opacity, and filter lists which directly manipulate those values on the relevant TransformNode / EffectNode in the property tree". Each Animation has a copy on the impl thread, and impl-only events skip the main thread. "Blink is able to move compatible animations off the main thread by promoting the animating element into a layer." — [cc/animation/README.md](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/animation/README.md); [docs/how_cc_works.md](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/docs/how_cc_works.md)
- Animations tick on the impl thread, which updates property-tree nodes on the pending tree and then the active tree. The README says animations "will be called every frame". — [cc/animation/README.md](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/animation/README.md)
- The layer-count limit is not in Blink's eligibility code. I found no hard layer-count cutoff in `compositor_animations.cc`. The only layer-related check is whether the paint-artifact compositor actually composited the needed property node. — [compositor_animations.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/core/animation/compositor_animations.cc)
- web.dev guidance: restrict animations to `opacity` and `transform` to stay on the compositing stage. Each layer costs memory and GPU upload, "On devices with limited memory creating new layers may cause more of a performance problem". — [web.dev animations-overview](https://web.dev/articles/animations-overview); [web.dev stick-to-compositor-only-properties](https://web.dev/articles/stick-to-compositor-only-properties-and-manage-layer-count)
- Raster scale during transform animation: cc avoids re-rastering at a changed scale during a transform animation by using the maximum animation scale, adjusting only if the ratio passes 1.5 (`kRatioToAdjustRasterScaleForTransformAnimation`). This matters only if the sprite sheet is also scaled. — [picture_layer_impl.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/layers/picture_layer_impl.cc)
- If tiles are missing while a layer's screen-space transform is animating, cc tracks `have_missing_animated_tiles` for that layer, so checkerboarding of an animating layer is handled specially. — [layer_tree_host_impl.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/trees/layer_tree_host_impl.cc)
- Sprite-with-`object-position` guidance (Josh Comeau) uses `steps()` over a position property; the search result describes the technique but does not say whether it is composited. — [joshwcomeau.com/animation/sprites](https://www.joshwcomeau.com/animation/sprites/)

### Inferences
- A sprite sheet moved with `@keyframes { to { transform: translateX(-N px) } }` and `animation-timing-function: steps(frames)`, inside an `overflow: hidden` wrapper, should be accepted by the eligibility code. Per frame, cc only changes a transform node and redraws the quad. I did not find a test or article confirming this end to end. Verify it in DevTools (Performance, "Compositor" animation track, and the Animations panel) before relying on it.
- Animating `background-position` or `object-position` is not in the eligible list. Each step change needs style recalc, a paint invalidation, a new display list, a commit, and re-raster of the affected tiles. With `steps()` the value changes only at step boundaries, but the main thread still has to run the animation at each step. This is unconfirmed by measurement.
- The compositor-friendly sprite design uses one big static texture. Per-frame work then reduces to a transform update plus compositing, with no raster after the first one. Memory is the whole sheet (see Q3).

### Gaps
- No Chromium source or article that explicitly tests `steps()` on a transform animation staying composited (the "steps()" conclusion rests on the absence of a rejection in one file).
- Layer-count thresholds and "layer too large" fallbacks for Blink compositing (CompositeAfterPaint) were not found. I did not search `paint_artifact_compositor.cc` for caps.
- A Mozilla bug mentions a "no bigger than the viewport" limit for transform animations; that is Firefox only, not Chromium. Not applicable and not verified for Chrome.

---

## Q2. How does Chromium animate GIF / animated WebP / AVIF in an img, and where does the cost land?

### Takeaway
Yes, `cc::ImageAnimationController` advances animated-image frames on the compositor (impl) thread with no main-thread involvement per frame. But it is not free: each frame advance creates a new compositor-initiated pending tree, raster-invalidates the tiles under the image, and re-rasters them, and each frame is decoded separately (decode cache keyed by frame index). The cost sits on compositor, raster worker and GPU threads, not on the main thread.

### Cited Findings
- "cc also handles all animation of animated gifs in Chrome. When gifs animate, they generate a new pending tree (initiated by the compositor thread instead of the main thread) with some raster invalidations and then re-raster tiles that are covered by that gif." — [docs/how_cc_works.md](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/docs/how_cc_works.md)
- Philip Rogers (Chromium), blink-dev, March 2021: "gif animations can run on the compositor thread", pointing to the image-decoding section of `how_cc_works.md` and `image_animation_controller.h`. — [blink-dev: How chromium handles gifs](https://groups.google.com/a/chromium.org/g/blink-dev/c/A9S4aO9Qkjc)
- The controller is "responsible for tracking state for ticking image animations in the compositor". It "advances the animation to the desired frame each time a new sync tree is created", and "|task_runner| is the thread on which the controller is used". — [cc/trees/image_animation_controller.h](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/trees/image_animation_controller.h) (path is `cc/trees/`, not `cc/tiles/`; read via a raw-text fetch of this file, mirrored at [sources.debian.org](https://sources.debian.org/src/chromium/139.0.7258.127-2/cc/trees/image_animation_controller.h))
- Scheduling, from the `.cc`:
  - It posts a delayed task (`delay = animation_time - now`). When the task fires it calls `RequestBeginFrameForAnimatedImages()`.
  - At `WillBeginImplFrame` it requests invalidation once `args.frame_time >= next_animation_time_`.
  - The state machine is Idle -> PendingRequestBeginFrame -> PendingImplFrame -> PendingInvalidation -> Idle.
  - So the wake-up rate follows the image's own frame durations, not the display refresh rate.
  — [image_animation_controller.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/trees/image_animation_controller.cc)
- Catch-up and repetition rules:
  - Frames are advanced by catching up from the last saved tick time; extra frames are counted as skipped (`last_num_frames_skipped_`).
  - If the animation is more than 5 minutes out of date (`kAnimationResyncCutoff = base::Minutes(5)`, gated by `enable_image_animation_resync`), it restarts from the current frame.
  - Loop count: a loop completes when the last frame is reached and the image is fully loaded; `kAnimationLoopInfinite` never stops, finite counts stop after `requested_repetitions_`.
  — [image_animation_controller.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/trees/image_animation_controller.cc)
- Gating (`PictureLayerImpl::ShouldAnimate`): only layers with valid tile priorities animate, and only if the image's rect intersects `visible_layer_rect()`. "animations are paused once they are not visible". `repetition_count == kAnimationPaused` also returns false. Animated images inside `<canvas>` are an exception and keep animating. — [picture_layer_impl.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/layers/picture_layer_impl.cc)
- State retention: "The AnimationState for images is persisted until they are cleared on navigation" so an image that scrolls out of the interest rect can resume. An image is paused when it has no animation drivers (no interested `PictureLayerImpl`). — [image_animation_controller.h](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/trees/image_animation_controller.h)
- Decode is per frame: `GpuImageDecodeCache` calls `paint_image.Decode(..., draw_image.frame_index(), ...)`, and decode work is a dependent task in the TileManager task graph running on worker threads. Chromium's own doc: "Image decoding receives a lot of special care in the TileManager, as they are the most expensive part of raster". — [gpu_image_decode_cache.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/tiles/gpu_image_decode_cache.cc); [how_cc_works.md](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/docs/how_cc_works.md)
- Frames are cached by frame key: `PaintImage::GetKeyForFrame(frame_index)` and `FrameKey(ContentId, frame_index)` identify per-frame pixel data, so repeated loops can hit the decode cache if frames are still resident. Limits: working set of at most `kMaxItemsInWorkingSet = 256` items and a byte budget (`max_working_set_bytes`). If an image does not fit (`EnsureCapacity` fails), it falls back to an "at-raster" decode, which blocks raster instead of using a pre-scheduled decode task. — [gpu_image_decode_cache.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/tiles/gpu_image_decode_cache.cc); [paint_image.h](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/paint/paint_image.h)
- Images wider or taller than `max_texture_size` are treated specially in the decode cache (`image_larger_than_max_texture` skips the YUVA path), and `LayerTreeHostImpl` scales oversized sources down to fit `max_texture_size`. — [gpu_image_decode_cache.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/tiles/gpu_image_decode_cache.cc); [layer_tree_host_impl.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/trees/layer_tree_host_impl.cc)
- Display path: `PictureLayerImpl::AppendQuads` also builds a `viz::PictureDrawQuad::ImageAnimationMap` of `paint_image_id -> frame index` from the controller, which means the frame choice travels with the draw quad (used by quad-based raster paths). — [picture_layer_impl.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/layers/picture_layer_impl.cc)
- Restart / stop / pause from script:
  - `BitmapImage::ResetAnimation()` clears cached frames and increments `reset_animation_own_timeline_sequence_id_` and the shared-timeline id. Per `paint_image.h`, bumping the sequence id "will reset this animation in the compositor for the first frame which has a recording with a PaintImage storing the updated sequence id".
  - So a reset needs one new paint recording (one main-thread paint), after which the compositor restarts the animation itself.
  - `SetAnimationPolicy()` also calls `ResetAnimation()`.
  - The controller keeps images on a shared timeline (`kShared`) unless they are given their own (`kOwn`), so multiple `<img>` of the same URL play in sync unless reset.
  — [bitmap_image.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/platform/graphics/bitmap_image.cc); [paint_image.h](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/paint/paint_image.h)
- CSS `image-animation` (`normal` / `paused` / `running`; `stopped` in the spec and in the mainline `bitmap_image.cc` code) gives per-element pause/restart without JS tricks. The blink-dev Intent to Ship lists Chrome 152 on desktop, Android and WebView, behind Finch feature `CSSImageAnimation`. The thread I saw shows open reviewer concerns and a pending TAG review. — [Intent to Ship: CSS Image Animation](https://groups.google.com/a/chromium.org/g/blink-dev/c/NOLPwZpc4CY); [CSS Image Animation spec](https://www.w3.org/TR/css-image-animation-1); [Intent to Prototype](https://groups.google.com/a/chromium.org/g/blink-dev/c/0kUk5-6TAfM)
- Format cost: Google's WebP FAQ says animated WebP "may use more CPU for decoding than GIF" ("higher CPU usage for straight-line decoding"). Animated WebP shipped in Chrome 32. — [WebP FAQ](https://developers.google.com/speed/webp/faq); [Intent to Ship: Animated WebP](https://groups.google.com/a/chromium.org/g/blink-dev/c/yujPcy889e4)
- Lighthouse recommends video formats instead of GIF for animated content, citing size and CPU. — [Lighthouse: efficient animated content](https://developer.chrome.com/docs/lighthouse/performance/efficient-animated-content)
- GIF decoding uses Wuffs (via `SkWuffsCodec`) in Chromium; a GIF frame may depend on earlier frames, so random access to a frame can cost multiple frame decodes. — [blink-dev thread](https://groups.google.com/a/chromium.org/g/blink-dev/c/A9S4aO9Qkjc); [SkWuffsCodec.cpp](https://skia.googlesource.com/skia/+/HEAD/src/codec/SkWuffsCodec.cpp); frame-dependency claim from a [codereview comment](https://codereview.chromium.org/2565323003) found via search snippet only

### Inferences
- Per-frame cost for an animated image = (decode of one frame, unless cached) + (GPU upload of that frame) + (re-raster of every tile the image touches). For a small emoji image the tile re-raster is small, but it goes through the full pending-tree -> activate path each frame, so it is heavier than a transform update.
- Because the controller is driven by the image's own frame delays, a 20-30 fps WebP wakes the compositor at that rate; it does not follow vsync. Frame pacing is decided by the container's timing, and my code read shows it cannot be changed from script except by pause/reset.
- Since reset needs one main-thread paint, "restart on demand" is cheap but not purely compositor-side. Fully stopping/restarting every reaction on a hot path (many per second) would cost one paint each. This is my reading of the `reset_animation_sequence_id` mechanism; unconfirmed in practice.
- The per-frame decode cost can be hidden only if the decode cache keeps all frames. The working set is capped at 256 items plus a byte budget, so a long, large animation could be decoded repeatedly each loop. I found no code that preloads all frames.

### Gaps
- No measurement of main-thread vs compositor CPU for animated WebP / GIF / AVIF in Chrome. The WebP FAQ is the only direct CPU statement, and it is qualitative.
- I did not find AVIF-animation (AVIS) specifics: whether AVIF animation uses the same `PaintImage` frame path, and its decode cost. Not researched.
- APNG: not researched; presumably the same `ImageAnimationController` path because it is a Blink `ImageDecoder`, but unconfirmed.
- The numeric byte budget for `max_working_set_bytes` was not found.
- Whether a long main-thread task blocks a compositor-initiated pending tree (for example through commit blocking) was not confirmed. `how_cc_works.md` says animations and input can be handled responsively "while the other thread is busy", but it says this about the general design, not specifically about image animation.

---

## Q3. GPU memory: large sprite sheet texture vs animated image decode

### Takeaway
A sprite sheet is held as tiled raster resources of the whole composited layer (and as decoded image data in the decode cache), so memory is roughly width x height x 4 bytes for the visible/prioritized tiles, with a hard cap on texture dimension (`max_texture_size`). An animated image holds only the frames the decode cache chooses to keep. I found no source that quantifies either for Chrome.

### Cited Findings
- cc rasters content in tiles ("for software raster tiles are roughly 256x256 px and for gpu raster tiles are roughly viewport width"). — [how_cc_works.md](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/docs/how_cc_works.md)
- Layer-count/memory cost: a 500x500 layer is 500 * 500 * 4 bytes = 1 MB (Chromium presentation cited in search results); on limited-memory devices layer promotion can cost more than it saves. — [web.dev](https://web.dev/articles/stick-to-compositor-only-properties-and-manage-layer-count) (the 1 MB arithmetic is from a [Chromium slide deck](https://docs.google.com/presentation/d/1_8PLdXVUPclq7aiWnTU7UES43NMjaUnRBbQYypmqrQQ/htmlpresent) that I saw only as a search snippet)
- Decode caches: software raster uses `SoftwareImageDecodeCache`; GPU raster uses `GpuImageDecodeCache`, which uploads decoded images into GPU discardable memory. — [how_cc_works.md](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/docs/how_cc_works.md)
- The GPU decode cache has a working-set item cap of 256, a byte cap, discards least-recently-used entries when over limit, and falls back to at-raster decode if an image does not fit. — [gpu_image_decode_cache.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/tiles/gpu_image_decode_cache.cc)
- An image whose width or height exceeds `max_texture_size` is handled separately (not uploaded as one texture). `LayerTreeHostImpl` has a scale-down path when source dimensions exceed `max_texture_size`. — [gpu_image_decode_cache.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/tiles/gpu_image_decode_cache.cc); [layer_tree_host_impl.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/trees/layer_tree_host_impl.cc)
- Anecdote (single developer gist, PNG sprite sheets in Chrome): sheets looked janky from decode overhead; suggested keeping sheets under 512x512 for about 25 fps. — [gist.github.com/3639830](https://gist.github.com/3639830) (anecdotal; format and Chrome version unknown)

### Inferences
- For an N-frame sheet of F x F frames, texture bytes are about N x F x F x 4 once decoded, resident for as long as the layer is alive. Example (my arithmetic): 60 frames of 128x128 RGBA = 60 x 16,384 px x 4 B = about 3.9 MB per distinct sheet. Sharing one sheet across many on-screen elements keeps one decoded copy (inference from `FrameKey`/content-id keyed caching), but each composited element that is a separate layer adds its own layer overhead.
- Animated image: memory is bounded by the cache working set, but peak CPU is higher because frames are decoded on demand.
- A sprite sheet in a `background-image` is decoded once per scale (decode cache is keyed by draw scale as well as content, per the `paint_image.h` comment on scale and animation frame) and lives in cache, while a layer-based sheet (transform approach) also needs raster tiles. Which is cheaper in practice was not measured.

### Gaps
- No Chrome-specific figure for how much GPU memory an N-frame sprite sheet or animated WebP actually uses; no measured `max_texture_size` per platform (it is GPU-dependent; commonly 8192 or 16384 but unconfirmed here).
- Whether Chromium rasterizes only the visible clipped part of a large transform-animated layer, or all tiles of the sheet, was not confirmed. Tile prioritization/interest-rect behavior for animating layers was not found in `picture_layer_tiling.cc` (no animation-specific code there).

---

## Q4. Do these paths keep animating during a long main-thread task? Offscreen/occluded throttling?

### Takeaway
Compositor CSS animations and compositor-driven image animation are designed to continue while the main thread is busy. Offscreen image animations are explicitly paused by `ShouldAnimate`. For compositor CSS animations I found no explicit offscreen pause in cc.

### Cited Findings
- web.dev: CSS and Web Animations "are typically handled on a thread known as the compositor thread", so "if the browser is running some expensive tasks on the main thread" they keep going; animations that need layout or paint can be interrupted. — [web.dev animations-overview](https://web.dev/articles/animations-overview)
- how_cc_works.md: the renderer uses multi-threaded cc "as its main thread (Blink) can be quite busy on some pages"; the active tree "can be updated with animations and scrolling to still be responsive". — [how_cc_works.md](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/docs/how_cc_works.md)
- Image animations are driven from the compositor thread (see Q2), so they also do not need the main thread per frame.
- Image animations pause when not visible: "animations are paused once they are not visible" (`ShouldAnimate` requires `HasValidTilePriorities()` and an intersection with `visible_layer_rect()`). `ImageAnimationController` is told via "Called whenever the ShouldAnimate response for a driver could have changed ... we would pause off-screen animations". — [picture_layer_impl.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/layers/picture_layer_impl.cc); [image_animation_controller.h](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/trees/image_animation_controller.h)
- Page-level visibility: `LayerTreeHostImpl::SetVisible(false)` resets frame sorters and event metrics. I only read the start of this function, not the full effect on animation ticking. — [layer_tree_host_impl.cc](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/trees/layer_tree_host_impl.cc)
- The cc animation README says nothing on offscreen or invisible elements. — [cc/animation/README.md](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/cc/animation/README.md)

### Inferences
- A compositor CSS animation on an element scrolled offscreen probably still ticks its property node, but when nothing is drawn it should not produce a draw. This is unconfirmed; the cc code for `NeedsTickAnimations` and offscreen handling was not read.
- Hidden tabs: no BeginFrames are produced for a hidden page, so both paths stop. Mostly a consequence of the frame scheduler, not read in code.
- A worker OffscreenCanvas path has no equivalent of the per-image visibility pause; the page must stop work itself (not researched here; see sibling notes).

### Gaps
- Whether a compositor CSS animation stops ticking when its layer is fully offscreen or occluded in current Chromium (e.g. through `AnimationHost` / `KeyframeEffect` visibility checks) was not found.
- Behavior under main-thread starvation was not tested; claims here come from design documents.

---

## Q5. Measurements and case studies for reaction/emoji animations

### Takeaway
I found no published benchmark or engineering post that compares CSS `steps()` sprites, animated WebP/GIF, and worker-canvas rendering for reaction or emoji playback in Chrome. Vendor material is qualitative.

### Cited Findings
- Telegram's blog says animated stickers (Lottie-based TGS, about 20-30 KB each) run at 60 fps and use less battery than GIFs. This is a statement about the TGS format versus GIF, not about browser compositor paths. — [Telegram: Animated Stickers Done Right](https://telegram.org/blog/animated-stickers)
- Telegram's API docs: custom video stickers and emoji use WEBM/VP9 and TGS for vector. — [Telegram stickers](https://core.telegram.org/stickers); [WEBM/VP9 encoding](https://core.telegram.org/stickers/webm-vp9-encoding)
- Lottie-in-browser CPU: an anecdotal forum post reports about 80% laptop CPU and lag for Lottie JSON animations in Chrome. — [LottieFiles forum](https://forum.lottiefiles.com/t/lottie-animations-high-resource-usage/359) (anecdote only)
- Animated GIF/WebP: the "animated GIF without the GIF" articles focus on size and video replacement, not compositor cost. — [Web Performance Calendar](https://calendar.perfplanet.com/2017/animated-gif-without-the-gif/); [Cloudinary](https://cloudinary.com/blog/evolution_of_img_gif_without_the_gif)

### Inferences
- The evidence in the sources supports the following ranking by main-thread cost. This is my synthesis, not a measured result.
  - Lowest: `steps()` + `transform` sprite (compositor only after first raster; this relies on the Q1 code reading).
  - Low to medium: animated WebP/GIF/APNG in `<img>`. No main-thread work per frame, but per-frame decode and tile re-raster on compositor/raster threads.
  - Medium to high: main-thread rAF with `background-position` (style + paint + commit per step) or `drawImage` of cached `ImageBitmap` (JS work plus a canvas draw per frame).
  - Worker OffscreenCanvas (ThorVG/wasm): keeps JS and render CPU off the main thread, but pays per-frame vector render CPU and a frame handoff to the compositor. Not investigated here.

### Gaps
- No Telegram Web, Discord or Slack engineering post found on sprite or animated-image emoji playback. Telegram Desktop/Web internals (rlottie workers) were not examined here.
- No first-party Chrome team article on impl-side animated image cost; the only sources are the cc source and `how_cc_works.md`.
- No numbers on frames per second, CPU percent, or memory for any of these paths. A local benchmark (Chrome tracing: `cc.debug`, `viz`, per-thread CPU) is the way to close this.
