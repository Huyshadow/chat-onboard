# Telegram Desktop v7.4.4: what you see when a reaction is tapped, removed or arrives

Source: `tdesktop-v7.4.4/Telegram/SourceFiles` (paths below are relative to it), plus lib_ui at the pinned commit `caaa3f1e` (cloned to scratchpad `libs/lib_ui`). Binary evidence comes from `strings.txt` of the installed app.

## Plain-words summary

When you pick a reaction from the picker, a **snapshot image** of the picker's emoji (a still frame, not a live animation) flies to the reaction pill in the bubble. It moves along a **parabola that rises 50 px**, in a **linear 300 ms** tween, and **shrinks into the 32 px icon slot**. During the flight it **cross-fades** into the reaction's own **"center icon" Lottie**. When the flight ends, three things start at once in an **overlay painted above every message** (it is not clipped to the bubble): the center Lottie plays once in place of the pill's still icon, an **"around" Lottie burst** plays at 2× the icon size, and for custom emoji only, **7 mini copies** of the emoji spray out over 0.7–1.4 s. The pill itself does not bounce or scale. A pill that is new fades in and grows from a circle to its full width over the same 300 ms. An existing pill keeps its "not chosen" colour during the flight, then switches colour in one frame. The count text and the other pills **jump to their new layout immediately, with no animation**.

Removing a reaction plays **no animation at all**: only the ~650 ms click ripple, then an instant re-layout. Someone else's reaction also arrives **with no animation**. The one exception is a reaction to *your own* message that is still **unread**: when the pill scrolls into view, the center icon and burst play in place, with no flight. The bubble gets no highlight. A paid (star) reaction plays its own star burst, picked at random from 3 local Lottie files, on every tap.

---

## 1. Actors and layers

| Piece | What it is | Where |
|---|---|---|
| `Ui::ReactionFlyAnimation` | One object per (message, reaction) holding the flight, the center Lottie, the around Lottie and the mini copies | `ui/effects/reaction_fly_animation.cpp/.h` |
| `InlineList` (`HistoryView::Reactions`) | The row of reaction pills in or under the bubble; each `Button` owns `unique_ptr<ReactionFlyAnimation> animation` | `history/view/reactions/history_view_reactions.cpp:81-95` |
| `Message::animateReaction` | Converts the args into pill-row coordinates and calls `InlineList::animate` | `history/view/history_view_message.cpp:1255-1307` |
| `HistoryInner::reactionChosen` / `ListWidget` | Start the flight from the picker's geometry | `history/history_inner_widget.cpp:564-598` |
| `Reactions::Manager` | Collects one `effectPaint` closure per painted message and paints them **after all messages** (overlay) | `history/view/reactions/history_view_reactions_button.cpp:485-505, 781-806` |
| `Ui::ReactionPaintInfo` | `{position, effectOffset, effectPaint}` passed through `ChatPaintContext::reactionInfo` | `ui/chat/chat_style.h:170-174, 223` |
| `Data::Reactions` | Picks and preloads the Lottie documents (center / around / generic / paid) | `data/data_message_reactions.cpp:603-645, 711-901` |

**Layering.** `InlineList::paint` draws only the pill background, the static icon and the text inside the message. Every active animation is pushed into a list, and that list is wrapped into `context.reactionInfo->effectPaint` (`history_view_reactions.cpp:584-641`). After each message is painted, `recordCurrentReactionEffect(itemId, QPoint(0, top))` stores that closure with the message's offset (`history_inner_widget.cpp:1588`, `history_view_list_widget.cpp:3625`). `Manager::paint` then runs every collected closure, translated, after the whole message list and after the hover reaction button (`history_inner_widget.cpp:1873`, `history_view_list_widget.cpp:3644`, `history_view_reactions_button.cpp:498-504`).

The effects are therefore:
- drawn on top of neighbouring bubbles, dates and userpics, and **not clipped by the bubble**;
- clipped only by the chat scroll widget (`HistoryInner`/`ListWidget`), so the picker popup itself is never painted over;
- each one returns the rect it painted. That rect is stored in `_activeEffectAreas[itemId]`, and `repaintItem` also invalidates it (`history_inner_widget.cpp:896-907`), so the burst is redrawn even when it extends outside the message's own rows.

## 2. Geometry and style constants

From `ui/chat/chat.style:674-717`:

- Pill: padding `5,2,7,2`, icon slot `reactionInlineSize = 18px`, gap between pills `reactionInlineBetween = 4px`, icon-to-text gap `reactionInlineSkip = 3px`. Height = 2 + 18 + 2 = **22 px**. Corner radius = height/2, so the pill is a capsule (`paintSingleBg`, `history_view_reactions.cpp:701-711`).
- Icon image: `reactionInlineImage = 32px`, centered on the 18 px slot (`skip = (18-32)/2 = -7`). The artwork has built-in transparent padding (`history_view_reactions.cpp:465, 569-571`).
- Userpic mode (private chats always; groups when there are ≤3 reactions in total): avatars `20px` with a `7px` overlap instead of a count (`chat.style:690-696`, `history_view_reactions.cpp:937-977`).
- Flight apex: `reactionFlyUp = 50px` (`chat.style:717`; default in `reaction_fly_animation.cpp:74`).
- Background of a non-chosen pill in a bubble: `msgFileBg` at opacity **0.12** (incoming) or **0.18** (outgoing) (`history_view_reactions.cpp:38-39, 500-503`). A chosen pill is fully opaque.

Sizes inside `ReactionFlyAnimation` (with `size = 32`, `InlineList::animate` → `history_view_reactions.cpp:825-829`):

| Layer | Source | Render size | Paint rect |
|---|---|---|---|
| Fly icon | `QImage` snapshot of the picker's current appear/select frame (`history_view_reactions_strip.cpp:237-249`), or `messageSendingFrom.frame` from the big emoji panel (`history_view_reactions_selector.cpp:1142-1149`) | picker size → 16 px | parabola, see §3 |
| Center | `centerIcon` Lottie (or `selectAnimation` at ×0.5 when there is no center icon); for paid reactions the star `centerIcon` at ×0.5; for custom emoji the custom emoji itself at text-emoji size | `32 × max(mult, 1)` | 32 px icon rect (`reaction_fly_animation.cpp:94-109, 132-136, 249-271`) |
| Around / effect | `aroundAnimation` Lottie; custom emoji → `chooseGenericAnimation` (the around Lottie of the matching emoji, else a random generic one); paid → random of 3 `star_reaction_effect1..3` | **64 px** (`size*2`) | `wide` = icon rect grown by half its size on each side, i.e. 64×64 centered (`:139, 190-204`) |
| Mini copies | custom emoji only, 7 copies | 0.6–0.9 × emoji size | area = 3× icon rect, 96×96 (`:193-197, 322-356`) |

## 3. Timeline: picking a reaction from the picker (hover strip or context menu)

```
t(ms)    0                 300                         ~300 + Lottie length (asset-defined, ~1-2 s)
         |-- FLY (linear) --|
picker   closes (own hide anim; "chosen" -> updateButton({}))
fly img  opacity 1 -> 0, parabolic path, size picker -> 16px
center   opacity 0 -> 1 (drawn in 32px rect that follows the fly)
                            |== center Lottie plays once (32px) ==|  static icon hidden
                            |====== around Lottie burst (64px, overlay) ======|
custom:                     |== 7 mini copies 700..1400ms, scale in 200 / out 200 ==|
pill(new) bg 0->1 opacity, width circle->full |  (no further change)
pill(old) unchosen colour  -> snaps to chosen colour at t=300
count/neighbours: re-laid out at t=0, no tween
                                                                   -> finished(): animation dropped on next paint,
                                                                      static 32px icon reappears
```

### Phase 0: tap/click (t = 0)

- `reactionChosen` (`history_inner_widget.cpp:564-598`): the reaction is toggled locally **first** (`item->toggleReaction`, optimistic). If the reaction is now chosen, `animateReaction` starts with `flyIcon` = the snapshot and `flyFrom` = the picker icon's rect mapped into item coordinates (`geometry.translated(0, -top)`). Picking a reaction that is already chosen removes it, and nothing flies (`:584-586`).
- `toggleReaction` → `notifyItemDataChange` (synchronous rpl) → `Element::itemDataChanged` → `updateReactions` → `InlineList::update` → `layoutButtons` (`history_view_element.cpp:3091-3097`, `history_view_reactions.cpp:127-232`). Pills are re-sorted by "count excluding mine" (paid first), and the new count text is set at once. **Neighbouring pills move to their new x position in one frame.** No width or position tween exists anywhere in `InlineList`. If the row wraps, the message height changes via `requestViewResize`, also with no tween.
- `Message::animateReaction` translates `flyFrom` into pill-row coordinates (`history_view_message.cpp:1268-1306`). It does nothing if the view is hidden or has zero width (`:1259-1261`).

### Phase 1: flight (0 → 300 ms)

`reaction_fly_animation.cpp:140-142, 210-238`:

- `kFlyDuration = 300`, `Animations::Simple` with the **default `anim::linear`** transition (lib_ui `ui/effects/animations.h:67-79`).
- x, width and height are interpolated linearly from `flyFrom` to the target. The target is the 32 px icon rect shrunk by `w/4` on every side, i.e. a **16×16** box (`lshift`/`rshift`, `:211-214`).
- y follows a **parabola** `y = a·t² + b·t + from` whose apex is `flyUp = 50 px` above the higher endpoint (`ComputeFlyParabola`, `:358-399`). With linear time, this alone gives a natural "toss" ease.
- **Cross-fade:** the fly image is drawn at opacity `1 - p` and the center frame at opacity `p`, in `wide` = the moving rect plus margins (so it grows back to 32 px around the 16 px core) (`:228-236`). Before t = 300 the center Lottie is **not playing**: it shows frame 0.
- Pill while flying (`history_view_reactions.cpp:477-531`):
  - **New pill** (`withoutMine < 1`, i.e. only you reacted): the static icon is skipped. `bubbleProgress = flyingProgress`, and the background opacity goes 0 → 1. The width grows from a **circle (height × height) to the full capsule**: `bubbleSkip` goes linearly from `h - w` to 0 and is applied as a negative right margin. The count text slides with it (`left = inner.x() + bubbleSkip`) (`:483-490, 521-527, 596`).
  - **Existing pill** (others already reacted): the static icon stays visible and the pill keeps the **unchosen** colour (`chosen = mine && (!animating || !flying || skipImage)`, `:492-493`). At t = 300 it switches to the chosen colour in a single frame. Nothing cross-fades.

### Phase 2: landing (t = 300 ms → end of the Lotties)

`flyCallback` drops the fly image and calls `startAnimations()` (`:45-55, 401-414`):

- The **center** Lottie (`AnimatedIcon::animate`) plays **once** at the asset's own frame rate and frame durations (lib_ui `ui/animated_icon.cpp:313-352, 381-405`; it stops on the last frame and does not loop). The pill's static image stays hidden while the animation object exists (`skipImage = animating && !flying`), so the Lottie replaces it in exactly the same 32 px spot. It is drawn in the overlay, not in the bubble.
- The **around** Lottie plays once at 64 px, centered on the icon, **uncolored** ("Must not be colored to text", `:202-203`). This is the "burst". Since it is twice the icon size, it spills well outside the 22 px pill and over the bubble edge and neighbours.
- **No scale bounce** on the icon or the pill. `scaleOutDuration` / `scaleOutTarget` exist but are 0 for chat bubbles; only other callers such as emoji status and stories use them (`:160-186`).
- **Mini copies (custom emoji only):** `_minis` runs over `kMiniCopiesDurationMax = 1400` ms, linear. Each of the 7 copies has a random duration of 700–1400 ms and a max scale of 0.6–0.9. Each one scales in over the first 200 ms of the shared 1400 ms clock and scales out over the last 200 ms of its own life. Each flies along its own parabola to a random `finalX ∈ [-48, 48]`, `finalY ∈ [36, 48]` (below the center), with an apex `flyUp` between 12 and about 48 px (`:23-30, 275-356`).
- **End:** `finished()` turns true when the fly, center, effect and minis have all stopped (`:428-435`). On the next paint, `InlineList::paint` moves the animation into a local `finished` vector, which is destroyed after painting (`history_view_reactions.cpp:470-476`). The pill then draws its cached static 32 px image again. That image is the first frame of the center Lottie rendered once (`data_message_reactions.cpp:798-850`). The center Lottie's last frame is visually the same, so the handoff has no visible jump.

### Picker side (the phase before t = 0, for context)

Hover button delays `kButtonShowDelay = 300`, `kButtonExpandDelay = 25`, `kButtonHideDelay = 300`; expand 300 ms, collapse 250 ms, toggle 120 ms, activate 150 ms (`history_view_reactions_button.cpp:32-39`). In the strip, a hovered icon scales to ×1.24 over 200 ms `sineInOut` and plays its `selectAnimation` once; an `appearAnimation` plays when the strip opens (`history_view_reactions_strip.cpp:25-26, 170-200, 280-305`). The fly snapshot is whichever of those frames is current (`:237-249`).

## 4. Other entry points

| Trigger | Args | What you see |
|---|---|---|
| Click an **existing pill** in the bubble that you hadn't chosen (`history_view_element.cpp:3001-3048`) | `{ .id }`, **no flyIcon** | Ripple (§5), then phase 2 starts immediately: center Lottie in place of the static icon plus the around burst. The pill colour and count change on the same frame. |
| **Double-click / quick reaction** (favourite) (`history_inner_widget.cpp:2800-2813`, `history_view_list_widget.cpp:4384`) | `{ .id = favorite }` before the toggle, only if not already chosen | Same as above: no flight. |
| **Paid (star)** pill click → `Payments::TryAddingPaidReaction` (`history_view_element.cpp:2995-3004`, `payments/payments_reaction_process.cpp:63-77`) | `{ .id = Paid() }` after the balance check succeeds; fires on **every** tap | Star center icon at ×0.5 plus a random one of 3 local `star_reaction_effect` Lotties (`data_message_reactions.cpp:621-645`). The pill uses `creditsBg3` / `creditsFg` colours (`history_view_reactions.cpp:507-509, 541`). Taps accumulate locally for `kPaidAccumulatePeriod = 5.5 s` before sending, with an undo toast (`data_message_reactions.cpp:56, 1638-1640`; `history_view_paid_reaction_toast.cpp`). Picking stars from the picker opens a details box instead (`history_inner_widget.cpp:568-574`). |
| **Custom emoji / premium** reaction | the custom id | The center is the custom emoji (animated custom emoji renderer, colored with the text colour if it is a "text color" emoji), the around Lottie is the generic one, and the 7 **mini copies** are added. Without premium, `ShowReactPremiumError` shows a premium box and **no animation plays** (`history_inner_widget.cpp:575-583`, `history_view_element.cpp:3036-3039`). In the bubble, custom emoji pills play their emoji continuously (paused under PowerSaving `kEmojiChat`) and are masked with large rounded left corners (`history_view_reactions.cpp:845-879`). |

## 5. Removing a reaction

- Click your chosen pill → `toggleReaction` removes it → `animateReaction` is called **only if** the id is still in `chosenReactions()` (`history_view_element.cpp:3041-3047`). For a removal it is not, so **no fly, burst or fade-out** plays.
- The only motion is the press **ripple**: `defaultRippleAnimation`, show **650 ms easeOutQuint**, hide **200 ms** linear, colour = text colour at alpha 25/255, masked to the capsule (`history_view_reactions.cpp:768-816, 549-568`; lib_ui `ui/effects/ripple_animation.cpp:86-99`, `ui/widgets/widgets.style:703-707`). The ripple is **cut off abruptly** if the pill's width changes, which happens whenever the count text changes width (`:550-552`).
- The pill switches to the unchosen colour and the count drops in **one frame**. If the count reaches 0, the pill disappears and the neighbours shift left instantly. If that removes the last reaction, the whole row is destroyed (`setReactions(nullptr)`, `history_view_element.cpp:2990-2994`) and the bubble shrinks with no tween.
- If an add animation is still running when you remove the reaction, the `Button` and its animation are destroyed with the pill when the count hits 0 (`layoutButtons` rebuilds the vector and only moves the buttons that still exist, `:210-231`). Otherwise the animation finishes, drawn over a pill that is now unchosen.

## 6. Someone else's reaction arrives

- A server update changes the reactions → `itemDataChanged` → instant re-layout: the count changes or an avatar is added, and a new pill simply **appears** with no fade or grow (the grow in §3 only runs when *your* fly animation is attached).
- **Unread reaction to your own message:** `hasUnreadReaction()` makes the paint loop mark the message as read only once the **pill's own y** is inside the visible area (`yShown(top + context.reactionInfo->position.y())`, `history_inner_widget.cpp:1534-1548`; `history_view_list_widget.cpp:3566-3580`). Then `markContentsRead(true)` → `Session::requestUnreadReactionsAnimation` → `Element::animateUnreadReactions` → `animateReaction({ .id })` for **every** reaction id that has an unread recent entry (`history_item.cpp:1995-2001`, `data_session.cpp:2401-2405`, `history_view_element.cpp:3579-3586`). You see the **phase 2 burst in place, with no flight**, once per unread reaction, on all views of the message.
- **No bubble highlight** for reactions: unread *mentions* call `enqueueMessageHighlight`, unread reactions do not (`history_inner_widget.cpp:1571-1578`). Outside the bubble, the chat shows a floating unread-reactions corner button with a counter. Pressing it scrolls the message so the **reaction button center** is in view (`history_widget.cpp:1985-1988`), and that scroll triggers the burst above.

## 7. Concurrency, scrolling, view rebuilds

- **Per pill: one animation.** `InlineList::animate` assigns a new `unique_ptr`, so a second trigger on the same reaction kills the running one mid-frame and restarts from the beginning (`history_view_reactions.cpp:818-830`). Fast repeated star taps restart the burst each time.
- **Per message: many.** Different reactions on one message animate together, and their areas are merged into one rect (`:622-640`).
- **Across messages: many.** `_collectedEffects` is keyed by message id, and all of them are painted (`history_view_reactions_button.cpp:498-504`). There is no global cap. CPU is bounded only because each animation is short and uses a once-only Lottie.
- **Scrolling mid-animation:** the animations are time-based (`crl::now()`) and keep advancing off-screen. The effect closure is only collected for messages painted in that frame, so a message outside the viewport draws no burst. When it scrolls back you see whatever part of the animation is left, or nothing. While visible, the overlay follows the message because the offset is recomputed every paint from the item's `top`. The burst is clipped at the edges of the chat scroll area. A deleted message removes its effect area (`Manager::remove`, `:575-581`).
- **View rebuilt** (edit, regroup, local → server id, context switch): `Element::setupReactions(replacing)` moves the running animations from the old view to the new one (`takeReactionAnimations` → `continueAnimations`, with the repaint callback rebound) (`history_view_element.cpp:2970-2985`, `history_view_reactions.cpp:881-903`). Because of this, the server ack never interrupts the burst.
- **Missing assets:** if the center Lottie is not downloaded yet, the constructor returns with `_valid = false` and nothing animates. The pill simply shows the static icon (`reaction_fly_animation.cpp:100-103, 136-138`). Clicking a pill preloads its center and around Lotties (`getState` → `preloadAnimationsFor`, `history_view_reactions.cpp:752-757`; `data_message_reactions.cpp:767-796`). Custom emoji without a loaded generic animation get no burst, but still get the minis.
- **Reduced motion:** `anim::Disabled()` makes `AnimatedIcon::animate` a no-op, so the Lotties show no motion (lib_ui `animated_icon.cpp:313-314`). PowerSaving `kEmojiChat` pauses custom emoji inside pills.

## 8. Preloaded animation documents (`data/data_message_reactions.cpp`)

- Parsed per reaction: `appear_animation`, `select_animation`, `center_icon`, `around_animation`. The code that read **`activate_animation` and `effect_animation` is commented out**, so Desktop never uses them (`:1418-1433`). All four parsed ones are cached at startup (`:1152-1155`).
- **Static pill icon:** the first frame of `centerIcon` (or of `selectAnimation` drawn at half size) at 64 px (`kSizeForDownscale`), scaled to 32 px and cached as a `QImage` (`:711-747, 798-850, 903-955`).
- `preloadAnimationsFor(id)` loads center + around on hover or press of a pill. `chooseGenericAnimation` picks the around Lottie for custom emoji. `choosePaidReactionAnimation` picks one of 3 local `star_reaction_effect%1` TGS files (`:603-645, 767-796`).
- **Lottie lengths are not in the client code.** They are set by each server asset (frame count / fps), and the client honours each frame's own duration.

## 9. Binary evidence (`strings.txt`, stripped build; names come mostly from lambda RTTI, so a missing name does not mean the code is missing)

| Name | Count | Notes |
|---|---|---|
| `ReactionFlyAnimation` | 52 | incl. `Ui::ReactionFlyAnimation::callback()::$_0`, `::flyCallback()::$_0`, `ReactionFlyAnimationArgs`, `ReactionFlyCenter` |
| `InlineList` | 10 | `HistoryView::Reactions::InlineList::paint(...)::$_0`, which is **the effectPaint overlay closure**; `InlineList::clickHandlerPressedChanged` (ripple mask lambda) |
| `animateReaction` | 8 | `HistoryView::Message::animateReaction(...)::$_0` (repainter), `Service::animateReaction` |
| `refreshReactions` | 12 | `Element::refreshReactions()::$_0` / click handler `(ClickContext)` lambda, the pill click path |
| `setupReactions` | 4 | `Element::setupReactions(Element*)::$_0`, the animation hand-off on view rebuild |
| `TryAddingPaidReaction` | 8 | both overloads, the paid tap path |
| `Reactions::Manager` (mangled `Reactions7Manager`) | present | ctor, `showButtonDelayed`, `computeButtonLink`, `showContextMenu` |
| `Reactions::Strip` (`Reactions5Strip`) | present | `waitMainReactionIcon`, `resolveCountTargetMethod` (hover scale) |
| `AnimatedIcon` | 144 | Lottie icon player |
| `RippleAnimation` | 88 | incl. `RoundRectMask` |
| `around_animation`, `center_icon`, `appear_animation`, `select_animation`, `activate_animation`, `effect_animation` | 2/1/2/2/2/4 | TL schema field names |
| `"Reaction '%1' not found"`, `"Unknown emoji in reactions"` | 2 / 2 | log strings from `data_message_reactions.cpp` |
| `readMessageContents` | 4 | the read call that triggers the unread burst |
| `animateUnreadReactions`, `requestUnreadReactionsAnimation`, `reactionChosen`, `recordCurrentReactionEffect`, `startEffectsCollection`, `lookupEffectArea`, `paintGetArea`, `takeReactionAnimations`, `continueAnimations`, `toggleReaction`, `chooseGenericAnimation`, `preloadAnimationsFor`, `ReactionPaintInfo`, `effectPaint`, `star_reaction_effect` | 0 | non-lambda methods / struct names are stripped; the `star_reaction_effect` TGS names live inside the compressed resources |

Also present: `Ui::EmojiFlyAnimation` and `Media::Stories::Reactions::startReactionAnimation`, which reuse `ReactionFlyAnimation` for emoji status and stories (not covered here).

---

## 10. How to reproduce in React / CSS / Web Animations

Assumed stack: Electron + browser Chromium. Keep everything on `transform`/`opacity`, which matches §1 of our `react_animation_techniques.md`.

| Telegram phase | Web technique |
|---|---|
| **Overlay layer** (`Manager::paint` after all messages) | One `position: fixed` (or absolute inside the scroll container) `<div class="reaction-fx-layer" style="pointer-events:none; contain: layout paint; inset:0">` rendered via a React portal **as a sibling above the message list, inside the scroll viewport's clip**. Each effect is an absolutely positioned child at `transform: translate(x,y)`. Do **not** put the burst inside the bubble: `overflow:hidden`, bubble radius and virtualization would clip or unmount it. |
| **Position tracking while scrolling** (offset recomputed every paint) | Put the layer *inside* the scroll content (absolute, same coordinate space as the rows) so it scrolls for free. Alternatively, store the pill's `getBoundingClientRect()` at start and re-read it on `scroll` via rAF. Key effects by `messageId:reactionId`. If virtualization unmounts the row, drop the effect, which matches Telegram (no burst off-screen). |
| **Optimistic toggle + instant re-layout** | Update the reaction state synchronously on click. For a 1:1 copy, render pills with no width/position transitions. |
| **Fly, 300 ms linear, 50 px parabola, shrink to 16 px, cross-fade** | WAAPI on the overlay `<img>` of the picker frame (snapshot: `canvas.drawImage(lottieCanvas)` → `toDataURL`, or simply reuse the same emoji image). Split the parabola into two nested elements: outer = x (and scale) with `easing: 'linear'`; inner = y with a 3-keyframe animation `[{ty:0},{ty: apex, offset: tApex},{ty: dy}]` where `tApex` = `t_0` from `ComputeFlyParabola`, with `ease-out` before the apex and `ease-in` after (a close approximation of a quadratic). Opacity `1 → 0`. In parallel, the center element (Lottie at frame 0, paused) runs opacity `0 → 1` along the same path. `duration: 300`. `fill: 'forwards'`, `.finished.then(startBurst)`. |
| **New pill grows from circle to capsule** | Pill `opacity 0→1` and `clip-path: inset(0 calc(100% - 22px) 0 0 round 11px) → inset(0 0 0 0 round 11px)` over 300 ms linear, in the same frame as the fly start. Clip-path keeps layout instant, like Telegram. Hide the pill's static icon (`visibility:hidden`) while its effect is alive. |
| **Existing pill colour snap at landing** | Toggle a `.chosen` class in the fly's `finished` callback, with no transition. |
| **Center Lottie (once, 32 px)** | `lottie-web` / `@lottiefiles/dotlottie-web` (canvas renderer) at 32 CSS px, `loop:false`, `autoplay` on landing. Remove it on `complete` and un-hide the static `<img>` (first frame pre-rendered and cached, like `resolveImageFor`). |
| **Around burst (once, 64 px, uncolored)** | Second Lottie canvas, 64×64, centered on the icon, `loop:false`, removed on `complete`. One canvas per active effect. Cap it yourself (e.g. 8 concurrent, oldest killed) if you want; Telegram has no cap. |
| **Custom-emoji mini copies (7, 700–1400 ms)** | 7 absolutely positioned `<img>`/`<canvas>` clones with WAAPI: random duration 700–1400 ms. Scale keyframes `0 → max (at 200/dur) → max → 0 (last 200 ms)`, max = rand(0.6, 0.9). x linear to rand(−1.5·32, +1.5·32); y parabola (same two-element trick) to rand(36, 48) px with apex rand(12, 48) px. All `transform`/`opacity`. |
| **Restart on repeat tap** (unique_ptr replace) | Keep a `Map<key, Animation[]>`. On a new trigger, call `.cancel()` on the old ones and unmount their nodes before starting again. |
| **Removal: ripple only** | CSS ripple: a `::after` circle at the click point, `transform: scale(0→1)` 650 ms `cubic-bezier(0.22,1,0.36,1)` (≈easeOutQuint), then `opacity → 0` 200 ms linear, colour `currentColor` at 10% alpha, `overflow:hidden; border-radius: 999px` on the pill. Change the count without a tween. |
| **Incoming reaction** | No animation. For an **unread reaction on my message**: an `IntersectionObserver` on the **pill element** (not the bubble) with `threshold` ≈ the pill's vertical center. On first intersect, send the read call, then run the landing phase (center + burst, no fly) for each unread reaction id. No bubble highlight. |
| **View rebuild hand-off** (`setupReactions(replacing)`) | Key the effect by stable `clientMsgId`, not server id, so a server ack or re-render never remounts the effect. The overlay-layer design gives you this for free. |
| **Paid / star** | Same landing phase, with the center at 0.5× and a random choice of 3 star burst Lotties. Fire on every tap and debounce the actual send by 5.5 s with an undo toast. |
| **Reduced motion / power saving** | Under `@media (prefers-reduced-motion: reduce)` (or an app toggle), skip the fly and burst entirely: show the end state, like `anim::Disabled()`. Pause animated custom emoji in pills. |
| **Missing assets** | Preload the center and around Lotties on pill `pointerenter` / picker open (`preloadAnimationsFor`). If they are not loaded at trigger time, skip the effect rather than waiting. |
