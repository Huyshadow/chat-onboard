# Telegram Desktop v7.4.4 — the reaction animation engine (server → pixels → cost)

Investigated 19 Nov 2026. Source: `tdesktop-v7.4.4` sparse clone + submodules shallow-cloned at the pinned commits into
`/private/tmp/claude-501/-Users-lap15231-Desktop-Onboarding-Project-chat-onboard/d91f1547-8ee6-47a1-955d-75cf1c1a661c/scratchpad/libs/`
(`lib_ui@caaa3f1`, `lib_lottie@fbb922c`, `lib_crl@de72466`, `lib_base@42a0e5d`, `lib_storage@ccdc725`, `cmake_helpers@7ceca30`).
Binary: `/Applications/Telegram.app` (v7.4.4, universal x86_64+arm64), strings dump `strings.txt` in this folder.

## Plain-words summary

A reaction animation is a set of small Lottie (`.tgs` = gzipped JSON) files that the server lists once per hour. The client
downloads them lazily: only when a message with that reaction is shown, or when you hover a reaction. They are stored in
Telegram's encrypted on-disk cache. **v7.4.4 no longer uses rlottie.** Lottie is drawn by **`tlottie`**, Telegram's own
CPU-only renderer written in Rust, statically linked. When you react, a `ReactionFlyAnimation` runs three things together:
a 300 ms flight of the icon along a curve, the "center" Lottie, and an "around" burst Lottie at 2× size. Each Lottie is
decoded one frame ahead on a background thread at **30 fps**, because 60 fps files are halved. Everything is drawn with
QPainter into the normal raster chat widget, with no OpenGL. Only the message's rectangle plus the effect's rectangle gets
repainted.

Cost per reaction is small: about two 64–128 px ARGB frames per Lottie and one background render per frame. There is **no disk frame
cache and no concurrency cap** on reaction effects. Missing assets are skipped instead of waited for. The "Interface
animations" power-saving switch, which battery-saver mode also forces on, turns them off completely.

---

## 1. Assets: what the server sends, what is used, where it lives

### 1.1 `AvailableReaction` → `Data::Reaction`
`data/data_message_reactions.h:32-46`: the struct keeps `appearAnimation`, `selectAnimation`, `centerIcon`,
`aroundAnimation`. **`staticIcon`, `activateAnimation`, `effectAnimation` are commented out** (lines 35, 38-39), so the client
never processes or downloads those three documents. `Reactions::parse` (`data_message_reactions.cpp:1408-1437`) has the matching
commented lines 1419, 1424-1427.

| Server field | Used for | Where |
|---|---|---|
| `appear_animation` | Plays once when the reaction strip (selector) opens | `history_view_reactions_strip.cpp:187-193, 413-415` |
| `select_animation` | Plays on hover in the strip. Also the fallback center icon at 0.5× when `center_icon` is missing | strip `:416-418`; `reaction_fly_animation.cpp:104-108` |
| `center_icon` | Static inline pill image (rendered first frame, 64 px) **and** the animated center of the fly | `data_message_reactions.cpp:733-742, 946-953`; fly `:104` |
| `around_animation` | The burst "effect" drawn at 2× the icon box | fly `:107, 139, 190-204` |
| `static_icon`, `activate_animation`, `effect_animation` | **unused** | `.h:35,38-39` |

Custom-emoji reactions (`ReactionId::custom()`): the center is a `Ui::Text::CustomEmoji`. The burst is the `around_animation` of
the standard reaction whose emoji equals the sticker's `alt`, if that file is already loaded. Otherwise it is a random **loaded**
document from the `inputStickerSetEmojiGenericAnimations` set (`chooseGenericAnimation`, `:603-620`; `randomLoadedFrom`,
`:646-662`; set fetched at `:1039-1044`, cached in `updateGeneric` `:1166-1184`, which kicks only the first one's download). Custom
reactions also spawn **7 "mini copies"** of the emoji that fly out on parabolas for 0.7–1.4 s (`reaction_fly_animation.cpp:24-30,
322-356`). Paid "star" reactions use 3 local bundled effects `star_reaction_effect1..3` (`:622-644`, see §5 for their specs).

### 1.2 Refresh and preload policy (`Data::Reactions`)
- The list is requested at session start and **every hour** (`kRefreshFullListEach = 1h`, `:48, 365-379`), with a hash, so it is
  usually a no-op.
- `updateDefault` (`:1132-1164`) creates a `DocumentMedia` view for the 4 docs of every **active** reaction and keeps it in
  `_iconsCache`. That only pins the bytes in RAM once they are loaded. **It does not start downloads.**
- Downloads start from `DocumentMedia::checkStickerLarge()` → `automaticLoad` (`data/data_document_media.cpp:284-292`). Triggers:
  - The inline pill needs its static image: `InlineList::prepareButtonWithId` → `preloadReactionImageFor` → `preloadImageFor` →
    `loadImage` (`history_view_reactions.cpp:249-258`; `data_message_reactions.cpp:723-756, 903-924`). It downloads `center_icon`
    (or `select_animation`), then renders its first frame to a 64 px `AnimatedIcon` (`kSizeForDownscale = 64`, `:50, 946-953`).
    `resolveImageFor` scales that frame to `st::reactionInlineImage` and drops the icon on a worker (`:810-856`).
  - Hovering a pill: `preloadAnimationsFor(id)` loads center + around (`history_view_reactions.cpp:757`; `:767-796`).
  - The reaction strip, once all its appear/select icons are loaded, calls `preloadAnimationsFor` for every strip reaction
    (`history_view_reactions_strip.cpp:419-431`).
- **No waiting.** `ReactionFlyAnimation` uses an asset only if `activeMediaView()->loaded()`. For a standard reaction whose center
  is not loaded, the constructor simply returns, so no animation plays (`reaction_fly_animation.cpp:113-138`). The effect is also
  optional (`:139`).

### 1.3 Disk cache
- Sticker documents of 10 MB or less are written whole (the gzipped `.tgs`) to the session `cache()` database with
  `kStickerCacheTag` (`data/data_document.cpp:745-757, 1043-1050, 1848-1850`; `storage/file_download.h:30, 33`). A `.tgs`
  over 2 MB is rejected (`Lottie::kMaxFileSize`, `lottie_common.h:21`).
- `Storage::Cache::Database` (lib_storage) is encrypted with the local key. Defaults are **1 GB total and 31 days**
  (`lib_storage/storage/cache/storage_cache_types.h:85-86`). A second database, `cacheBigFile`, holds **rendered** frame caches (below).
- **Reaction fly/center/around animations have no rendered-frame cache.** `AnimatedIcon` re-runs the Lottie renderer every
  time the animation plays (see §2.3). Rendered caches exist for other paths:
  - `Lottie::Cache` for stickers, emoji interactions and message effects (§2.4).
  - Custom-emoji atlas cache (`Ui::CustomEmoji::Cache`): all frames packed 16 per row into one ARGB32 image, whole-image LZ4,
    version 2, under 180 frames, stored in `cacheBigFile` under key `bigFileBaseCacheKey + LottieCacheKeyShift(0x0F, sizeTag)`
    (`lib_ui/ui/text/custom_emoji_instance.cpp:24-26, 219-245`, `custom_emoji_instance.h:102`; `data/stickers/data_custom_emoji.cpp:293-325, 384-391`).

## 2. Lottie playback

### 2.1 Renderer: rlottie is gone, now `tlottie` (Rust, CPU, SIMD)
- `lib_lottie/CMakeLists.txt` links `desktop-app::external_tlottie` privately. `cmake_helpers/external/tlottie/CMakeLists.txt`
  shows it is a header, `tlottie.h`, plus the single static archive `libtdesktop_rust.a`
  (`cmake_helpers/external/tdesktop_rust/CMakeLists.txt`: "Every Rust dependency is built into this one archive").
- There is no `Telegram/ThirdParty/rlottie` submodule in v7.4.4 (`git ls-tree HEAD Telegram/ThirdParty`).
- `lottie/details/lottie_instance.cpp:71-174` covers the whole renderer interface:
  - `tlottie_new_with_options(json, fitzModifier, …, colorReplacements, TLOTTIE_CHANNEL_BGRA)`.
  - `tlottie_width/height/frame_rate/frame_count`.
  - `tlottie_render(instance, frameIndex, w, h, buffer, count, 1)`, which writes straight into the QImage's bits when the
    width fits (`:135-160`). Otherwise it goes through a scratch buffer + `PlaceCentered` (`:161-173`).
  - The comment at `:121-123` says the aspect fit "that rlottie applied on its own" is now computed by Telegram code. That
    confirms the migration.
- Output format: `QImage::Format_ARGB32_Premultiplied` (`lottie_common.h:23`).

### 2.2 Limits and frame rate
- `lottie_frame_renderer.h:21-25`: "Frame rate can be 1..30 or 60". `kNormalFrameRate 30`, `kMaxFrameRate 60`,
  `kMaxSize 4096`, `kMaxFramesCount 210`.
- **60 fps files are played at 30 fps by default.** The renderer renders every second frame:
  - `FrameProviderDirect` checks `GetLottieFrameMultiplier`: `Quality::Default && rate == 60 → 2`
    (`lottie_frame_provider_direct.cpp:16-21, 45-52`).
  - `Lottie::FrameGenerator`, used by `AnimatedIcon`, so by **all reaction animations**, **always** halves 60 fps
    (`lottie_frame_generator.cpp:20-27`).
  - `Lottie::Icon` halves only with `limitFps` (`lottie_icon.cpp:251`).
  - Only `Quality::High` keeps 60 fps. Message effects use it (`stickers_emoji_pack.cpp:313-320`).
- So reactions render at **30 fps** even though the `.tgs` files are authored at 60 fps (§5).

### 2.3 Engines and who uses which

| Class | What it is | Threads | Used by |
|---|---|---|---|
| `Ui::AnimatedIcon` (lib_ui `ui/animated_icon.cpp`) + `Lottie::FrameGenerator` | Plays once. Holds `_current` + `_preloaded` frames (2 frames). Next frame rendered via `crl::async`. Timing via `Ui::Animations::Simple` (`:313-353, 383-412`) | init on `crl::async` (`:203-213`); per-frame `crl::async` (`:178-200`); main paints | **All reaction pieces**: inline static icon, strip appear/select (`history_view_reactions_strip.cpp:33-42`, rendered at `ConvertScale(96)`), fly center + around (`reaction_fly_animation.cpp:113-139`) |
| `Lottie::SinglePlayer` (`lottie_single_player.cpp`) | One animation, 4-frame ring `SharedState` (`lottie_frame_renderer.h:96-97`), optional disk cache | decode on the shared `FrameRenderer` queue; display timing by `base::Timer` on main (`:229-249`) | Big stickers, **message effects / emoji interactions** (`stickers_emoji_pack.cpp:273-326`) |
| `Lottie::MultiPlayer` | Many animations in lockstep on one renderer | same | Sticker panels |
| `Lottie::Icon` (`lottie_icon.cpp`) | UI icon with frame range, `Simple`-driven, preloads next frame via `crl::async` | `crl::async` | Menu/settings icons |
| `Lottie::FrameRenderer` (`details/lottie_frame_renderer.cpp`) | **One global serial queue** (`crl::object_on_queue`, `FrameRenderer::Instance()` `:470-477`) that walks every registered `SharedState` and fills free ring slots (`:150-183, 251-293`) | serial background queue (GCD on macOS: lib_crl CMake `CRL_USE_DISPATCH` for APPLE) | Single/MultiPlayer |

Frame pacing in the player: `countFrameDisplayTime = started + delay + 1000*(skipped+index)/rate`
(`lottie_frame_renderer.cpp:295-306`). If the main thread shows a frame late, `addTimelineDelay` moves the timeline back
(`:380-412`; `lottie_single_player.cpp:243-249`). **Frames are delayed, never dropped.** Under load the animation runs
slower but stays smooth.

`AnimatedIcon` pacing: each frame carries `duration = 1000*multiplier/rate` (`lottie_frame_generator.cpp:26`). On every
`Simple` tick, `wantedFrameIndex` moves on only when the preloaded frame is ready and its time has come
(`animated_icon.cpp:383-412`). If the background render is late, the icon waits on the current frame.

### 2.4 `Lottie::Cache`, the rendered-frame disk cache (not used by reactions)
`lottie/details/lottie_cache.{h,cpp}`, `lottie_cache_frame_storage.cpp`; enabled by `DESKTOP_APP_LOTTIE_USE_CACHE=ON`
(`cmake_helpers/variables.cmake:33`).
- Encoder `YUV420A4_LZ4` (`lottie_cache.h:35-37`):
  - ARGB is converted to **YUV420P with ffmpeg `sws_scale`**.
  - Alpha is packed to **4 bits** (two pixels per byte, `frame_storage.cpp:120-131`).
  - Each frame is **LZ4**-compressed. If the XOR delta against the previous frame compresses smaller, that is stored
    instead, flagged by a **negative length** (`frame_storage.cpp:320-344`).
  - The result is lossy: chroma subsampling plus 4-bit alpha.
- Header: 8×int32 (encoder, size, original, fps, frameCount, framesReady) (`lottie_cache.cpp:249-265`). `sizeRounding = 8`
  px (`:61-63`, direct path 2 px). Entries are capped at **10 MB** (`kMaxCacheSize`, `:22`). Partial caches are written
  and resumed (`framesReady`, `:205-247`).
- Stored in `cacheBigFile` under a key derived from the document key, plus a shift for size tag and colour replacements
  (`chat_helpers/stickers_lottie.cpp:42-66`). Message effects use multiple cache keys per document (`stickers_emoji_pack.cpp:279-298`).

### 2.5 Sizes rendered (logical px; style values scale with interface scale)
- Inline pill: `reactionInlineSize 18`, image box `reactionInlineImage 32` (`ui/chat/chat.style:675-676`). The static icon comes
  from a 64 px render, smooth-scaled to `32*DPR` (`data_message_reactions.cpp:820-848`).
- Fly: `ReactionFlyAnimation(…, size = st::reactionInlineImage)` (`history_view_reactions.cpp:818-829`).
  - Center at `size * max(centerSizeMultiplier,1)` = 32.
  - Around effect at `size*2` = 64, painted into a 2× rect (`reaction_fly_animation.cpp:131-139, 190-203`).
  - **`sizeOverride` is not multiplied by `DevicePixelRatio`.** On Retina the frames seem to be rendered at logical size and
    upscaled by QPainter (inferred from `animated_icon.cpp:80-100`; not measured).
- Strip icons: 96 px (`history_view_reactions_strip.cpp:24-30`).
- Message effects: `MessageEffectSize = 2 × min(112, 256)` = 224 logical × DPR. Emoji interaction effect = 3× emoji
  (`history_view_sticker.cpp:45-48, 216-231`; `chat.style:171`).

### 2.6 Memory (estimates from the code, not measured)
- `AnimatedIcon`: two ARGB frames. 64×64×4 = 16 KB each; at 128 px, 64 KB each. Plus the tlottie composition tree for the
  parsed JSON. Effect JSONs are 240–390 KB uncompressed (§5); tree size is unknown.
- `SinglePlayer`: 4 ARGB frames, plus a `prepared` copy if the requested size differs. A 448 px message effect is about
  0.8 MB per frame, so about 3.2 MB, plus YUV+A buffers (about 2 bytes/px ×2) when cached.
- Reactions keep `DocumentMedia` bytes for every active reaction's 4 files pinned in RAM once they are loaded (`_iconsCache`).

## 3. Timing system

- **Global tick:** `Ui::Animations::Manager` (lib_ui `ui/effects/animations.cpp`).
  - It is one main-thread manager for every `Basic`/`Simple`.
  - `kAnimationTick = 1000 / st::universalDuration` = 1000/120 = **8 ms** (`:26`; `basic.style:135`). That gives about a
    120 Hz tick ceiling, with a `Qt::PreciseTimer` (`:187-193`).
  - A new animation forces an immediate queued update (`_forceImmediateUpdate`, `:95-103, 183-185`).
  - The manager also updates whenever crl drains the main queue (`on_main_update_requests`, throttled to every 4 ms or more,
    `:27, 79-84`).
  - **Not vsync-driven.** It runs on a timer, and Qt coalesces the `update()` calls into the next backing-store flush.
- **`Simple`** maps `now - started` through an `anim::transition` (`linear` by default; `easeOutCirc`, `easeOutQuint`,
  `sineInOut`, `bumpy` and others in `animation_value.h:34-45`). If `anim::Disabled()`, `time = duration`, so it **jumps to the end**
  (`animations.h:389-396`).
- **Reaction timeline** (`reaction_fly_animation.cpp:23-30, 45-55, 140-147, 401-414`):
  1. If the reaction came from the selector, `_fly` runs 0→1 over **300 ms**, linear. The icon moves on a parabola
     (`ComputeFlyParabola`, `:358-381`) up by `reactionFlyUp 50px` and cross-fades into the center frame (`:210-238`).
  2. At the end, `startAnimations()` starts the center `AnimatedIcon`, the around `AnimatedIcon` and the mini copies
     (`_minis` for 1400 ms).
  3. An optional scale-out tracks the remaining effect frames (`:160-178`).
  4. `finished()` once all have stopped (`:428-435`). The animation is then dropped during the next paint
     (`history_view_reactions.cpp:470-475`).
- Selector constants: toggle 120 ms, expand 300 ms, collapse 250 ms, button show delay 300 ms
  (`history_view_reactions_button.cpp:32-39`). Hover scale 1.24 over 200 ms (`strip.cpp:26-27`).
- **Threads.** On macOS `crl::async` is GCD (lib_crl `CMakeLists.txt:68-72`). `crl::on_main` posts back. `MainQueueProcessor`
  drains on update requests (`lib_ui/ui/main_queue_processor.cpp:75-95`).
- **Triggers from the server.** Reading a message with an unread reaction calls `HistoryItem::markContentsRead(fromThisClient)` →
  `Session::requestUnreadReactionsAnimation` → `Element::animateUnreadReactions` → `animateReaction({id})` for each unread reaction
  (`history_item.cpp:1995-2002`; `data_session.cpp:2402-2406`; `history_view_element.cpp:3579-3586`). Own picks come from the selector
  (`history_inner_widget.cpp:584-597`) or a double-click (`:2811`).

### Power saving and reduced motion
`ui/power_saving.h:12-26` defines 11 flags. The settings UI groups them in `settings/settings_power_saving.cpp:140-189`.

| Flag | Effect on reactions |
|---|---|
| `kAnimations` ("Interface animations") | `anim::SetDisabled(true)` (`power_saving.cpp:19-29`). **Kills reaction effects entirely**: `AnimatedIcon::animate` is a no-op when `anim::Disabled()` (`animated_icon.cpp:313-314, 335-337`), and `_fly`/`_minis` `Simple`s jump to the end |
| `kEmojiChat` | Pauses custom-emoji frames inside pills (`history_view_reactions.cpp:864-868`). Standard bursts still play |
| `kEmojiReactions` | Pauses animated emoji only in the full reactions panel (`chat_helpers/emoji_list_widget.cpp:4286-4292`) |
| `kChatEffects` | Gates message effects / emoji interactions (`history_view_emoji_interactions.cpp:173-174`), send-animations and Thanos. **Does not gate reaction bursts** |
| Battery saver | `PowerSaving::SetForceAll(saving && !ignore)` turns every flag on (`core/application.cpp:365-370`) |
| OS "Reduce motion" | **Not read**: no `reduceMotion` / `accessibilityDisplayShouldReduceMotion` in SourceFiles, lib_ui or lib_base |

## 4. Painting cost

- **Raster QPainter only.** The chat list is `HistoryInner : Ui::RpWidget` (`history/history_inner_widget.h:116-118`), a plain
  QWidget painted into the backing store. OpenGL, Metal and RHI appear only in calls, media viewer, PiP and premium 3D covers
  (grep of SourceFiles). Every Lottie frame is made on the CPU by tlottie and blitted with `drawImage`, with optional
  colorize/scale (`lottie_frame_renderer.cpp:73-118`).
- **No separate overlay for reaction bursts.** Each message's `InlineList::paint` collects running animations into
  `context.reactionInfo->effectPaint` (`history_view_reactions.cpp:622-640`). The list records it per item
  (`Manager::recordCurrentReactionEffect`, `history_view_reactions_button.cpp:798-806`). After all messages are drawn,
  `Manager::paint` paints the effects on top of everything in the same widget and stores each effect's bounding rect
  (`:485-505`).
- **Partial repaint.** The repaint callback is `Message::repaint()` (`history_view_message.cpp:1255-1263`). That leads to
  `HistoryInner::repaintItem`, which calls `update()` on the message's vertical range **plus** the stored effect area
  (`history_inner_widget.cpp:896-909`). Repaints are **skipped for 100 ms after each scroll** (`kSkipRepaintWhileScrollMs`,
  `history_widget.cpp:235, 8336-8344`). Off-screen messages are not painted, so their animations stall and are cleaned up
  when they finish.
- **Message effects / emoji interactions (not reactions) do use an overlay.** It is a transparent, mouse-transparent
  `Ui::RpWidget` layer over the list, updated by rect union (`history_view_emoji_interactions.cpp:303-341`).
- **Concurrency limits.**
  - Reaction bursts: **none**. Each pill button can own one `ReactionFlyAnimation`, and `animateUnreadReactions` starts one per
    unread reaction id. The natural bounds are "visible messages × reaction kinds" and the 30 fps render rate.
  - Message effects / emoji interactions: `kMaxPlays = 5`. At 3 or more plays, new ones wait until one is half done.
    Delayed ones are dropped after 2 s (`history_view_emoji_interactions.cpp:32-35, 490-520`).
- **Per-frame work, reaction burst.** About 2 tlottie renders (center + around), each at 32–64 px, on GCD. Two or three
  `drawImage` calls. Up to 7 custom-emoji paints for custom reactions. One partial widget update per 8 ms tick.

## 5. Bundled animation assets (read from `Telegram.rcc`, the app bundle was left unchanged)
`/Applications/Telegram.app/Contents/Resources` has no loose `.tgs`/`.json` files. Assets are compiled into Qt resource files.
I copied `Telegram.rcc` to the scratchpad and parsed it with a small rcc reader (`scratchpad/scripts/rcc_extract.py`). It holds
123 `.tgs` files. The reaction/effect ones:

| File (`:/animations/…`) | gz | JSON | fps | frames | duration | canvas | layers |
|---|---|---|---|---|---|---|---|
| star_reaction_appear.tgs | 6.5 KB | 45 KB | 60 | 43 | 0.72 s | 512² | 11 |
| star_reaction_select.tgs | 4.7 KB | 43 KB | 60 | 121 | 2.02 s | 512² | 9 |
| star_reaction_center.tgs | 5.7 KB | 36 KB | 60 | 125 | 2.08 s | 512² | 6 |
| star_reaction_effect1.tgs | 22.6 KB | 238 KB | 60 | 90 | 1.50 s | 512² | 46 |
| star_reaction_effect2.tgs | 45.6 KB | 368 KB | 60 | 83 | 1.38 s | 512² | 37 (+1 asset) |
| star_reaction_effect3.tgs | 28.7 KB | 393 KB | 60 | 85 | 1.42 s | 512² | 52 |
| star_reaction_toast.tgs | 13.8 KB | 55 KB | 60 | 109 | 1.82 s | 512² | 5 |
| chat/sparkles_emoji.tgs | 8.4 KB | 107 KB | 60 | 180 | 3.00 s | 512² | 23 |

All are authored at 60 fps on a 512² canvas. The burst effects are 40–50 layers and about 1.4 s long, played at 30 fps
(§2.2), so about 42–45 rendered frames. Standard emoji reactions are **not** bundled: they come from the server (§1).
`lib_ui.rcc` has no `.tgs`/`.json`.

## 6. Binary evidence (stripped build; a missing string does not prove the code is absent)

| Probe | Hits | Meaning |
|---|---|---|
| `rlottie` / `librlottie` / `rlottie::` | 0 / 0 / 0 | rlottie not linked |
| `tlottie` | 18 | Rust source paths `…/Libraries/tlottie/src/renderer/cpu/{backend,canvas,cells,executor,gradient,simd}.rs`, `composition/{json,parse}.rs`, `frame/evaluator.rs`: a **CPU** renderer with SIMD and a cell/dense rasterizer |
| `TLOTTIE_COV_BUDGET_KB` | 1 (inside a string blob) | env-var tuning knob for coverage buffer; with panics "fresh fill requires dense rasterizer" / "cell rasterizer" |
| `tlottie_render`, `tlottie_new_with_options` | 0 | Function names stripped (static Rust archive) |
| lib_lottie source paths | `lottie_cache.cpp`, `lottie_cache_frame_storage.cpp`, `lottie_frame_provider_cached_multi.cpp`, `lottie_frame_renderer.cpp`, `lottie_instance.cpp`, `lottie_frame_generator.cpp`, `lottie_icon.cpp`, `lottie_single_player.cpp`, `lottie_multi_player.cpp` | Cache build is on |
| `Counter value in Lottie::SharedState::…` | 6 | `lottie_frame_renderer.cpp` assertion text |
| `Unexpected modifier in MapModifier` | 2 | `lottie_instance.cpp:28` |
| `ReactionFlyAnimation` | 52 | RTTI/lambda names, e.g. `HistoryView::Message::animateReaction(Ui::ReactionFlyAnimationArgs&&)::$_0` |
| `AnimatedIcon` 144, `SinglePlayer` 36, `MultiPlayer` 24, `FrameProviderCachedMulti` 8, `FrameRendererObject` 2, `EmojiInteractions` 80, `PowerSaving` 356, `DocumentIconFrameGenerator` 6 | present | |
| `inputStickerSetEmojiGenericAnimations` 4, `availableReaction` 20, `around_animation` 2, `center_icon` 1, `effect_animation` 4, `activate_animation` 2 | present | TL schema strings (fields exist in schema even if unused) |
| `API Error: Reaction` 2, `Cached emoji size too big` 2 | present | log strings from §1 |
| Source paths `reaction_fly_animation.cpp`, `history_view_reactions*.cpp`, `data_message_reactions.cpp`, `animated_icon.cpp`, `ui/effects/animations.cpp`, `custom_emoji_instance.cpp`, `data_custom_emoji.cpp`, `stickers_emoji_pack.cpp` | present | |
| `sws_scale` | 4 | ffmpeg swscale (used by the Lottie cache YUV conversion, among others) |
| `star_reaction_effect`, `YUV420A4`, `LZ4_compress_default`, `kEmojiChat`, `Lottie::Cache` | 0 | Resource names live inside the rcc. Enum and constant names do not survive compilation |
| `QOpenGLWidget` 42, `QRhi` 154 | present | Qt GL/RHI is in the binary for calls and media viewer, not the chat list |
| `otool -L` | no lottie or rlottie dylib; only system frameworks + bundled Swift runtime | renderer statically linked |
| `nm -gU … \| grep -i lottie` | 0 | no exported symbols |

## 7. Equivalent in our stack (React + Chromium: Electron + browser)

What Telegram teaches: keep reaction bursts **small, short, CPU-rendered off the main thread, at 30 fps, skip if not
preloaded, and drawn on one layer above the list**. They do this without a per-play disk frame cache because the frames
are tiny. Concrete recommendations:

1. **Format and renderer.**
   - **Default: pre-rendered sprites/animated WebP or WebM-with-alpha for the fixed reaction set.** Our set is small and known.
     Pre-render each `.tgs` at build time to a 30 fps atlas at 2× (e.g. 64→128 px, about 42 frames), or to VP9-alpha WebM / animated WebP.
   - Decoding then happens in the browser's image/video pipeline off the main thread, and playback can be compositor-friendly.
     Sprites are a CSS `steps()` animation on `transform`/`background-position`, or a `<canvas>` blit. That is the closest
     match to Telegram's "frames on a worker, blit on main".
   - APNG works too but is heavier. Use WebM for bigger bursts (message effects).
   - **lottie-web** (checkout `5.13.0` at `/Users/lap15231/Desktop/Onboarding_Project/lottie-web`) **only for dynamic or custom
     content.** Use the **canvas renderer in a worker**: `build/player/lottie_canvas_worker.js` with `OffscreenCanvas`. Avoid
     the SVG renderer for bursts. A 40–50-layer burst like `star_reaction_effect3` means hundreds of DOM nodes per play, with
     style and paint on the main thread.
   - **rlottie-wasm / thorvg-wasm (or `@lottiefiles/dotlottie-web`, which is thorvg-based) in a Worker is the faithful port**
     of Telegram's design: a CPU rasterizer → RGBA buffer → `ImageBitmap`/`OffscreenCanvas`. Choose it if we need many
     user-supplied Lottie files (custom emoji). Telegram itself left rlottie for its own Rust renderer, so a wasm rasterizer is
     the same architecture.
2. **Frame rate.** Cap Lottie playback at 30 fps (halve 60 fps sources), as Telegram does (`lottie_frame_generator.cpp:20-27`).
   Drive it from `requestAnimationFrame` in the worker, or post frames at 33 ms. Like Telegram, when late, **delay** the
   timeline instead of dropping frames.
3. **Frame caching.**
   - Reactions: cache **decoded frames in memory per (asset, size)**, as ImageBitmap arrays or a sprite sheet. Reuse them
     across plays and evict LRU. That beats Telegram, which re-renders every play.
   - Persist the **source files** in Cache Storage / IndexedDB (Telegram: encrypted cache DB, 1 GB / 31 days). Persist
     pre-rendered sheets only for heavy effects, the way `Lottie::Cache` does (lossy YUV420 + 4-bit alpha + LZ4 delta, ≤10 MB);
     for us, a WebM is that.
   - Preload like Telegram does:
     - The static icon when a pill is first shown.
     - Center + burst on hover over a pill or when the picker opens.
     - **Never block on network:** if not loaded, skip the burst and just update the pill.
4. **Layering and repaint.** Render all bursts into **one absolutely-positioned overlay layer** above the virtualized list
   (`pointer-events:none`, `contain: strict`, one `will-change: transform` canvas). Do not use per-message layers, and do not
   re-render React per frame.
   - Telegram paints bursts in the list widget after all messages and invalidates `message rect ∪ effect rect`. Our version:
     the list stays static and only the overlay canvas updates.
   - Keep animation state out of React state: refs + imperative canvas.
   - Pause or skip bursts during active scroll, as Telegram suppresses item repaints for 100 ms after a scroll.
5. **Concurrency cap.** Telegram has no cap on bursts but caps effects at 5 (3 before half-done, drop after 2 s). Adopt
   **max 3–5 concurrent bursts**, drop queued ones older than 2 s, and only animate when the message is in view
   (IntersectionObserver).
6. **Power saving.**
   - Map Telegram's flags to settings. `kAnimations` = "Interface animations": when off, no bursts at all and instant
     transitions. `kEmojiChat` = pause animated custom emoji in chat. `kChatEffects` = message effects.
   - **Honor `prefers-reduced-motion: reduce`** (Telegram does not) as an implicit `kAnimations`.
   - In Electron, wire `powerMonitor.on('on-battery')` / `isOnBatteryPower()` and `'thermal-state-change'` to force all flags,
     as `SetForceAll` does. In the browser, the Battery Status API is Chromium-only; use it as a hint.
   - Also stop work when `document.visibilityState === 'hidden'`.
7. **Budget to target** (from Telegram's numbers):
   - A burst is ≤1.5 s at 30 fps, rendered at 2× of a 32 px icon (64 px logical, 128 px device).
   - About 2 frames of 64 KB in flight per Lottie if decoding on the fly, or about 2.7 MB per cached 45-frame 128² RGBA sheet.
     Prefer WebP/WebM on disk at tens of KB.
   - Main thread: 1–3 `drawImage` calls per burst per frame.
