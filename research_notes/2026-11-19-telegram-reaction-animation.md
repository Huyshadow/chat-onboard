# Telegram Desktop 7.4.4: reactions and their animation (deep dive)

Date: 2026-11-19. Target: installed `/Applications/Telegram.app` (Telegram Desktop 7.4.4, `com.tdesktop.Telegram`). Method: strings from the stripped binary + the official `v7.4.4` source and its pinned submodules (lib_ui `caaa3f1e`, lib_lottie `fbb922c`). No runtime capture (app never launched), no REA decompilation (Hopper timed out). Data/sync side of reactions: [2026-11-19-telegram-desktop/reactions.md](2026-11-19-telegram-desktop/reactions.md).

## Short answer

Picking a reaction is a **300 ms flight** of a still emoji image along a 50 px parabola into the pill, then two Lotties play once: the **center icon** (32 px) in the pill and an **"around" burst** (64 px) painted on an overlay above all messages, so it spills over the bubble. There is no bounce, no count roll and no layout tween — neighbours re-layout instantly, and removal has no animation at all. Underneath, every reaction Lottie is rendered on a CPU worker at **30 fps** (60 fps files are halved) by Telegram's new Rust renderer `tlottie`, and painted with plain QPainter.

## 1. The chooser (before the tap) — [detail](2026-11-19-telegram-desktop/reaction-picker-animation.md)

Two pickers share one icon strip (`Strip`):

**Hover pill next to the message** (`history_view_reactions_button.cpp:32-41`, all verified):

| Step | Constant | Value | Easing |
|---|---|---|---|
| Appear after pointer rests on message | `kButtonShowDelay` | 300 ms (restarts on every move) | — |
| Show / hide fade | `kToggleDuration` | 120 ms, scale 1/3→2/3 | sine in-out |
| Pointer near → active | `kActivateDuration` | 150 ms, scale 2/3→1 | sine in-out |
| Rest inside → expand | `kButtonExpandDelay` / `kExpandDuration` | 25 ms, then 300 ms, up to +100 px | easeOutCirc |
| Collapse | `kCollapseDuration` | 250 ms | easeOutCirc |
| Hide after leaving message | `kButtonHideDelay` / `kButtonExpandedHideDelay` | 300 ms / 0 ms if expanded | — |
| Wheel scroll | `kMaxReactionsScrollAtOnce` | ≤2 icons per event | — |

Icons 22 px on a 28 px pitch; 10 px hover slack; 24 px edge fade masks scaled by how much is hidden. The pill's "expand to full grid" button is commented out in 7.4.4.

**Context-menu strip** (right click): 40 px pill, 26 px icons, unrolls with the menu's 200 ms easeOutCirc; each icon plays its *appear* Lottie as the edge reaches it. Order: paid ⭐, quick reaction, favourites, top (14), recent (40), rest. Chevron → full selector: 40 ms delay, size over 300 ms easeOutCirc, corner radius 20→8, emoji pop in with a diagonal stagger.

**Every icon** (`history_view_reactions_strip.cpp:26-27`): hover scales 1→**1.24** over **200 ms**, re-rendered at the bigger size (not bitmap-stretched); the *select* Lottie plays once (never loops, not restarted mid-play). At rest it shows frame 0.

**Why it opens instantly:** assets are requested when the hovered message changes (before the 300 ms delay ends); one decoded icon per reaction is cached for the session and shared by all pickers; the pill's rounded background + shadow are pre-drawn as 32 frames.

```
NO BUTTON --300ms rest--> SHOWN --near--> ACTIVE --rest 25ms inside--> INSIDE (expanded strip)
    ^          120ms        |    150ms      |          300ms easeOutCirc    | click icon
    +------ HIDDEN (120ms fade) <-----------+-----------------------------+
            (leave message: 300ms, or 0ms if expanded; other message: immediate)
```

## 2. The tap — [detail](2026-11-19-telegram-desktop/reaction-tap-animation.md)

Constants verified in `ui/effects/reaction_fly_animation.cpp:23-30,139-142`.

```
t(ms)    0                 300                         ~300 + Lottie length (asset, ~1-2 s)
         |-- FLY (linear) --|
fly img  opacity 1 -> 0, parabola (reactionFlyUp 50px), size picker -> 16px
center   opacity 0 -> 1 (frame 0, follows the fly)
                            |== center Lottie once (32px), static icon hidden ==|
                            |====== around burst (64px = 2x, overlay) ======|
custom emoji:               |== 7 mini copies 700..1400ms, scale in/out 200ms ==|
new pill  opacity 0->1, width circle->full over 300ms
old pill  keeps "not chosen" colour, snaps to chosen at t=300
count / neighbour pills: re-laid out at t=0, no tween
```

- Overlay: bursts are painted by `Reactions::Manager::paint` after all messages, clipped only by the scroll area.
- One animation per (message, reaction): a repeat tap restarts it. No global cap on concurrent bursts.
- Animation keeps running on the clock off-screen; if the message view is rebuilt (edit, server ack) the animation is handed to the new view.
- Asset not downloaded yet → no animation, just the static icon (never waits).
- **Removing:** no animation — only the press ripple, then instant re-layout.
- **Someone else's reaction:** no animation, except an **unread reaction on your own message**, which plays the burst in place (no flight) when the pill scrolls into view.
- **Paid ⭐:** half-size star center + one of 3 local star bursts at random, every tap; requests batched 5.5 s with undo toast.
- Server assets used: `appear`, `select`, `center_icon`, `around_animation`. `static_icon`, `activate_animation`, `effect_animation` are commented out and never downloaded.

## 3. The engine — [detail](2026-11-19-telegram-desktop/reaction-animation-engine.md)

1. **Renderer: tlottie (Rust), not rlottie.** lib_lottie links `tlottie` (CPU, SIMD) from `libtdesktop_rust.a`; tlottie `.rs` paths are in the binary; exact-case `rlottie` has 0 hits. (Case-insensitive search gives false hits like `Sticke`**`rLottie`**`Size`.)
2. **30 fps for reactions:** `Lottie::FrameGenerator` sets `_multiplier = 2` for 60 fps files (`lottie_frame_generator.cpp:21-26`). It keeps 2 frames and renders the next on a background queue. Only full-quality message effects stay at 60 fps.
3. **No rendered-frame cache for reactions** — re-rendered each play. The `.tgs` source sits in the encrypted media cache DB. (A frame cache exists for stickers/effects: YUV420 + 4-bit alpha, LZ4, XOR deltas.)
4. **Clock:** one main-thread animation manager ticking every 8 ms (~120 Hz), not vsync-locked. Late main thread delays the timeline rather than dropping frames.
5. **Painting:** raster QPainter in a normal widget (no GPU for chat). Repaint only message rect + effect rect; repaints suppressed for 100 ms after scroll.
6. **Power saving:** only "Interface animations" (`kAnimations`) disables reaction bursts; battery saver forces it. OS reduce-motion is not read.
7. Bundled star-reaction assets (inside `Telegram.rcc`): 60 fps, 512² canvas, 0.7–2.1 s, 36–52 KB; effects 1.4–1.5 s, 37–52 layers.

## 4. How to copy this in our React/Chromium app

| Telegram piece | Web equivalent |
|---|---|
| Hover pill with 300 ms rest delay, 120/150 ms scale+fade | Pointer-move debounce timer; `transform: scale()` + `opacity` transitions only |
| Expanding strip 300/250 ms easeOutCirc | `clip-path: inset()` or height via `transform: scaleY` on a wrapper; `cubic-bezier(0.075, 0.82, 0.165, 1)` (easeOutCirc) |
| Icon hover ×1.24 / 200 ms, re-rendered sharp | Render icon canvas at 1.24× resolution, scale down at rest so hover stays crisp |
| Select/appear Lottie once, frame 0 at rest | lottie canvas player: `goToAndStop(0)`, `playSegments` once on hover; ignore re-hover while playing |
| Preload on hovered-message change | Start fetching/decoding when hover target changes, not when the pill shows |
| 300 ms parabolic flight | WAAPI: outer element moves x/size linearly, inner element does y as 3 keyframes (0, −50 px, 0), image fades out while center fades in |
| Burst over neighbours | One non-interactive overlay layer (absolutely positioned inside the scroll content, `pointer-events: none`), keyed by client message id + reaction |
| center + around Lottie, 30 fps | Pre-rendered 30 fps sprite sheets / animated WebP at 2× for our fixed set; lottie-web canvas in a worker (OffscreenCanvas) only for dynamic ones. Avoid the SVG renderer for bursts |
| No anim on remove / others' reactions | Keep it: instant re-layout, ripple only; `IntersectionObserver` to play the burst for unread reactions on my messages |
| Skip if asset not loaded | Same — never block the reaction on the animation |
| No concurrency cap | Better to cap at 3–5 concurrent bursts and honour `prefers-reduced-motion` (Telegram doesn't) |

## Open
- Not observed running: needs one launch + login to screen-record and confirm the feel (Lottie durations are per asset).
- DPR handling of rendered frames is inferred from code, not measured.
