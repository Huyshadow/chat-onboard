# Telegram Desktop v7.4.4: how the reaction chooser looks, moves and behaves

Source: `/Users/lap15231/Desktop/Onboarding_Project/tdesktop-v7.4.4/Telegram/SourceFiles` (paths below are relative to it).
lib_ui at pinned commit `caaa3f1e` (cloned to `.../scratchpad/libs/lib_ui`, cited as `lib_ui/...`).
Binary evidence: `artifacts/telegram-investigation/2026-11-19/strings.txt`.
Investigated 19 Nov 2026. Read-only.

## Summary

Telegram Desktop has two separate reaction choosers. They share one icon-strip component (`Strip`).

1. **Hover button ("corner reaction").** When the mouse rests over a message for 300 ms, a small pill appears at the bubble's bottom corner. It shows only your quick (favourite) reaction, as a still image. If the pointer moves into the pill and stays 25 ms, the pill grows **vertically** (up, or down near the top edge) by up to 100 px into a scrollable column of reactions. The edges of the column fade with gradients. Clicking the collapsed pill sends the quick reaction. This chooser has no grid, search or "expand" button: in v7.4.4 the expand button is commented out.
2. **Right-click context menu.** A horizontal pill strip (40 px tall) sits above the normal menu, with a small "thought bubble" tail under it. As the menu opens, the strip unrolls from left to right. When there are more reactions than columns (or custom emoji are allowed), the last cell is a chevron. Clicking the chevron grows the strip into the full emoji panel in place. The panel has a categories footer, search and custom-emoji sets. It grows over 300 ms (easeOutCirc), its corners go from radius 20 to 8, and the emoji pop in with a diagonal staggered scale-in (420 ms in total).

**Hover behaviour of one icon (both choosers).** The icon scales from 1.0 to 1.24 in 200 ms (sine in-out). Its "select" Lottie plays **once** and does not loop. It replays only after the pointer has left and the previous play has finished. Each icon also plays its "appear" Lottie once, when it first scrolls or unrolls into view. At rest an icon shows frame 0 of its select animation. The collapsed hover pill is a pre-rendered still image. Icons open instantly for three reasons:
- One decoded animation object per document is cached for the whole session.
- Icons start downloading as soon as the hovered message changes, which is 300 ms before the pill appears.
- The pill's background and blurred shadow are pre-rendered in 32 cached frames, so no animation frame has to blur anything.

## 1. Where it is driven from

| What | Where |
|---|---|
| Manager created, one per chat list widget | `history/history_inner_widget.cpp:396-399`, `history/view/history_view_list_widget.cpp:583` |
| Mouse move → `updateButton(params)` | `history_inner_widget.cpp:5503-5560` (`mouseActionUpdate`); list widget `:5571-5622` |
| Params: none while dragging, selecting, in select mode, or when the setting is off | `history_inner_widget.cpp:5433-5457` |
| Mouse leaves the widget → `updateButton({.cursorLeft=true})` | `history_inner_widget.cpp:4914`; list `:5047-5048` |
| Hovered message changes → `_reactionsItem = item` → `SetupManagerList` pushes the reaction list | `history_inner_widget.cpp:5540-5542`, `:527-529`; `history_view_reactions_button.cpp:834-922` |
| Button position | `history/view/history_view_message.cpp:5344-5392` (`Message::reactionButtonParameters`) |
| Setting "corner reaction", default **on** | `core/core_settings.h:1124` (`_cornerReaction = true`); toggle `settings/sections/settings_chat.cpp:1715-1726`; turning it off hides the button: `history_inner_widget.cpp:531-537` |
| Right-click menu → `AttachSelectorToMenu` | `history_inner_widget.cpp:3960-3980`; list `:4607` |
| Horizontal swipe gesture hides the button | `history_view_reactions_button.cpp:491-494` |

The reaction list is refreshed when top, recent, default, favourite or tags change. Refreshes are debounced by `kRefreshListDelay = 100 ms` (`button.cpp:41, 891-902`). A change to premium status also refreshes it (`:870-874`).

## 2. Hover button state machine

States: `enum class ButtonState { Hidden, Shown, Active, Inside }` (`history_view_reactions_button.h:67-72`). There is also a Manager-level "not created yet / scheduled" phase.

```
                      mouse moves over message M (params.outside=false)
                      ┌──────────────────────────────────────────────┐
                      │ Manager: _scheduledParameters = p            │
 [NO BUTTON] ────────►│ timer restarted (300 ms) on every pointer    │  (debounce: appears
      ▲               │ move; the first move only stores params      │   after 300 ms at rest)
      │               └──────────────┬───────────────────────────────┘
      │ pointer leaves M before      │ kButtonShowDelay 300 ms fires → new Button
      │ timer → cancel               ▼
      │                      ┌──────────────┐  scale 1/3→2/3, opacity 0→1
      │                      │    SHOWN     │  120 ms sineInOut (kToggleDuration)
      │                      │ pill 36×32,  │
      │                      │ quick emoji  │
      │                      └──┬────────▲──┘
      │   pointer within 10 px  │        │ pointer leaves 10 px padding
      │   of the pill           ▼        │ (150 ms, scale →2/3)
      │                      ┌──────────────┐  scale 2/3→1.0, 150 ms sineInOut
      │                      │    ACTIVE    │  (kActivateDuration)
      │                      └──┬────────▲──┘
      │   pointer inside the    │        │ pointer leaves inner+10 px:
      │   36×32 inner rect, at  │        │ height collapses 250 ms easeOutCirc
      │   rest ≥25 ms (debounce,│        │ (kCollapseDuration); scroll→0 or
      │   kButtonExpandDelay)   ▼        │ cross-fade if scrolled ≥40 px
      │                      ┌──────────────┐  height +min(n·28+4, 100) px,
      │                      │    INSIDE    │  300 ms easeOutCirc (kExpandDuration)
      │                      │ vertical     │  wheel scroll ≤2 icons/event
      │                      │ strip, hover │  hover icon ×1.24 + select Lottie
      │                      └──────┬───────┘
      │                             │ click icon → chosen → updateButton({}) → HIDDEN
      │   ┌─────────────────────────┴───────────────────────────────┐
      │   │ HIDDEN (fading; in _buttonHiding until opacity 0)       │
      └───┤ opacity →0 over 120 ms; scale stays where it was        │
          │ triggered by: hovered message changes (immediate),      │
          │ pointer outside message while SHOWN → 300 ms hide timer │
          │ (0 ms if it was INSIDE), click/choose, swipe gesture,   │
          │ setting off, message removed                            │
          └─────────────────────────────────────────────────────────┘
```

Details with citations (`history/view/reactions/history_view_reactions_button.cpp`):

- **Constants** (`:32-41`): `kToggleDuration 120`, `kActivateDuration 150`, `kExpandDuration 300`, `kCollapseDuration 250`, `kButtonShowDelay 300`, `kButtonExpandDelay 25`, `kButtonHideDelay 300`, `kButtonExpandedHideDelay 0`, `kMaxReactionsScrollAtOnce 2`, `kRefreshListDelay 100`.
- **Show debounce** (`Manager::updateButton`, `:398-436`):
  - If the hovered message changes, the old button goes to `Hidden` and into `_buttonHiding`, where it keeps fading. The strip selection is cleared and the show timer is cancelled (`:402-411`).
  - If the pointer is not over the message (`outside`), the schedule is cancelled (`:422-425`).
  - Otherwise the timer restarts (300 ms) whenever the global pointer moves (`:427-435`). The pill therefore shows 300 ms after the mouse **stops** over a message.
  - Once the pill exists, moves go straight to `Button::applyParameters` (`:416-420`).
- **State choice** (`Button::applyParameters`, `:144-185`):
  - `inner` = pill rect minus the shadow margins.
  - `active` = the pointer is inside `inner` plus `reactionCornerActiveAreaPadding` (10 px on every side).
  - `inside` = the pointer is inside `inner`, or (active and already Inside). This gives hysteresis: once expanded, you can drift 10 px outside without it collapsing.
  - Entering `inside` arms `_expandTimer` for 25 ms, and every pointer move re-arms it (`:159-170`).
  - When the pointer is outside the message and the state is `Shown`, `_hideTimer` runs for 300 ms, or 0 ms if the pill was just expanded (`:178-184`).
- **Scale/opacity** (`:290-313`): `ScaleForState`: Hidden 1/3, Shown 2/3, Active 1, Inside 1. Opacity is a linear map from scale 1/3→2/3 onto 0→1, clamped at 1. Scale and opacity animate with **sineInOut** (`:272-286`). Duration is 120 ms to or from Hidden, otherwise 150 ms (`:268-270`).
- **Height** (`:234-264`): Inside → `_expandedHeight`; other states → collapsed height. Expanding takes 300 ms and collapsing 250 ms, both **easeOutCirc** (`:253-260`). Going to Hidden freezes the height (`:239-247`).
- **Expand direction** (`:187-204`): up by default. It goes down only if growing up would leave the visible area and growing down fits. Formally, `up = (top - added >= visibleTop) || (bottom + added > visibleBottom)`. The direction is locked while Inside or while the height is animating (`:156-158`).
- **Collapse style** (`:249-251`, `:99-109`):
  - If scrolled less than `reactionCollapseFadeThreshold` (40 px), the collapse animates the scroll back to 0 in proportion to height ("Scroll").
  - Otherwise it cross-fades ("Fade"). The strip fades out while the main emoji fades in, sliding from a 20 px offset (`reactionMainAppearShift`, `:687-700`).
- **Wheel** (`:115-138`, `:387-396`):
  - Wheel events are taken only when the pill is Inside, the pointer is over it, the event is vertical, and the content can scroll.
  - The step is capped at ±2 × 28 px per event.
  - After scrolling, a synthetic MouseMove is sent so the hovered icon updates.
  - Horizontal wheel events pass through to the chat.
- **Hit-testing** (`:507-542`): index = `round(offsetFromBase + scroll + between/2) / 28`, clamped. `Strip::setSelected(index)` runs on every mouse move, and that call is what triggers the hover scale and the Lottie.
- **Right-click on an icon in the hover strip** (`:808-828`) opens a one-item popup, "Set as quick reaction" (`lng_context_set_as_quick`). It is not offered for the current favourite, the paid ⭐ reaction, or tags. Wiring: `history_inner_widget.cpp:2853-2860`.
- **Click on the collapsed pill** hits index 0, which sends the favourite (quick) reaction.

### 2a. Hover button geometry (`ui/chat/chat.style:702-717`)

| Token | Value | Meaning |
|---|---|---|
| `reactionCornerSize` | 36×32 | Pill inner size |
| `reactionCornerShadow` | margins 4,8,4,8 | Room for the shadow, so the outer box is 44×48 |
| `reactionCornerCenter` | (7, −9) | Centre = bubble right edge + 7 px, bubble content bottom − 9 px. It mirrors to the left (x = −7) for right-aligned layouts (`history_view_message.cpp:5369-5380`). The +7 is dropped when the fast-share / go-to-original button is shown |
| `reactionCornerImage` | 22 px | Icon size in the vertical strip. Hover makes it 22 × 1.24 ≈ 27 px |
| `reactionCornerSkip` | −4 px | Icons overlap, so the pitch is 32 − 4 = **28 px** |
| `reactionExpandedSkip` | 2 px | Top and bottom inset when expanded |
| `reactionCornerAddedHeightMax` | 100 px | Maximum growth, about 3.6 extra icons visible, then scroll |
| `reactionCornerActiveAreaPadding` | 10 px | Hysteresis zone around the pill |
| `reactionGradientStart / Size / FadeSize` | 8 / 24 / 24 px | Edge fade masks |
| `reactionAppearStartSkip` | 2 px | An icon must be at least 2 px inside the clip before its appear Lottie starts |
| `reactionMainAppearShift` | 20 px | Main emoji slide during the cross-fade collapse |
| `reactionCollapseFadeThreshold` | 40 px | Scroll vs fade collapse |

The button is also clamped horizontally so it never leaves the list (`history_view_message.cpp:5385-5390`).

### 2b. Drawing: rounded rect, shadow, edge fades

- **Collapsed pill**: `Ui::RoundAreaWithShadow` (`lib_ui/ui/effects/round_area_with_shadow.cpp`).
  - Each frame is a rounded rect with radius = inner height / 2 = **16 px**, so it is a full pill (`button.cpp:635-642`).
  - The shadow is the same rounded rect, inflated by 2.5 px, shifted 0.5 px down, filled with `shadowFg`, then box-blurred with radius 3 (`round_area_with_shadow.cpp:388-421`; `lib_ui/ui/image/image_prepare.cpp:607-630`, `radius = 3`).
  - **32 pre-rendered frames** (`kFramesCount = 32`, `round_area_with_shadow.h:18`) cover scales 1/3→1. The current scale is quantized to a frame index (`button.cpp:595-603`), so no blur ever runs during the animation.
  - The quick-reaction emoji gets the same 32-frame cache (`Strip::validateEmoji`, `strip.cpp:533-575`). Its source is a static 96 px render (`kSizeForDownscale`) of the select animation's first frame, downscaled (`strip.cpp:24, 486-517`).
- **Expanded pill** (`button.cpp:625-726`):
  - It is drawn into an offscreen `_expandedBuffer` sized 44 × (48 + 100) (`:335-337`): solid `windowBg`, then the strip, then the gradients.
  - Then `overlayExpandedBorder` masks the buffer with `DestinationIn` to the rounded shape and draws the shadow on top (`round_area_with_shadow.cpp:198-232`).
  - The corner radius goes from height/2 (16) to width/2 (18) as `expandRatio` rises (`button.cpp:708-717`).
- **Edge fade masks** (`paintInnerGradients`, `button.cpp:729-771`):
  - Two cached 24 px vertical gradient images, solid background color fading to transparent (`Images::GenerateShadow`), placed 8 px from the top and bottom edges.
  - Each gradient's opacity = `expandRatio × hiddenPixelsOnThatSide / 24`. A fade appears only on a side where content is scrolled out of view, and reaches full strength after 24 px of hidden content.
- **Clip**: the strip is clipped to the pill's inner rect (`button.cpp:666-677`). An icon that leaves the clip resets its appear and select state (`strip.cpp:126-135, 350-363`), so it plays the appear animation again when it scrolls back in.

## 3. The Strip: static vs Lottie, hover animation, preloading

File: `history/view/reactions/history_view_reactions_strip.cpp`.

- **Constants** (`:24-27`): `kHoverScale = 1.24`, `kHoverScaleDuration = 200 ms`.
- **Per-icon data** (`strip.h:98-109`):
  - `appear` and `select`: `Ui::AnimatedIcon` objects decoded from the reaction's `appearAnimation` and `selectAnimation` documents (TGS/Lottie, through `DocumentIconFrameGenerator`, `strip.cpp:33-43`).
  - `selectedScale` animation and the flags `appearAnimated`, `selectAnimated` and `selected`.
- **What is painted** (`paintOne`, `strip.cpp:168-198`):
  1. If the appear animation has not played yet and the icon is inside the "animation rect" (clip inset 2 px top and bottom), it starts. It plays once.
  2. While the appear animation runs, its frames are drawn.
  3. Otherwise the current frame of the **select** animation is drawn. At rest that is frame 0, so a resting icon is a still Lottie frame. Emoji whose `emojiUsesTextColor` flag is set are tinted with `textFg`.
- **Hover** (`setSelected`, `strip.cpp:277-310`):
  - Entering an icon starts `selectedScale` from 1 to 1.24 over 200 ms, **sineInOut**. Leaving reverses it from 1.24 to 1.
  - On enter, the select Lottie plays **once**, unless any of these holds: it has already played during this hover (`selectAnimated`), the icon's appear has not happened yet, the select is already animating, or the appear is still animating.
  - `selectAnimated` is cleared only after the play has finished **and** the pointer has left (`clearStateForSelectFinished`, `:365-371`). Wiggling inside one icon therefore never restarts it, and quick re-entry during playback doesn't restart it either.
- **Plays once, never loops**: `AnimatedIcon::animate()` runs from frame 0 to the last frame and stops (`lib_ui/ui/animated_icon.cpp:313-353, 393-397`). The duration comes from the Lottie timeline; without one it falls back to `kDefaultDuration = 800 ms` (`:21`). `jumpToStart` resets an icon to frame 0 (`:355-360`).
- **Scale geometry** (`resolveCountTargetMethod`, `strip.cpp:142-166`):
  - Above 1.0 the icon is **re-rasterized** at the bigger size (`hoveredSize = round(size × 1.24)`), not upscaled. Below 1.0 it is shrunk from the base size.
  - The icon grows around its cell centre and neighbours do not move. With the −4 px pitch, a hovered icon overlaps its neighbours.
- **Appear in the hover strip**:
  - The first icon is the quick reaction already shown in the collapsed pill. It is pre-marked as appeared (`strip.cpp:458`), so it doesn't replay.
  - Each other icon plays its appear animation once, at the moment the growing pill reveals it.
  - When the pill collapses back to the single-emoji view, `clearAppearAnimations()` resets everything (`button.cpp:704-706, 773-779`; `strip.cpp:327-348`).
- **Preloading and caching**:
  - `applyList` → `resolveMainReactionIcon` → `loadIcons` (`strip.cpp:77-109, 395-432, 450-472`) runs when the hovered message changes (`SetupManagerList` push), which is before the 300 ms show delay ends.
  - `loadIcons` creates media views and calls `checkStickerLarge()`, which starts the download. A `downloaderTaskFinished` subscription calls `checkIcons()` until everything has loaded.
  - Once all the appear/select icons are ready, `preloadAnimationsFor(id)` also fetches each reaction's `centerIcon` and `aroundAnimation` (`data/data_message_reactions.cpp:767-801`). The "fly to message plus burst" effect after a pick is therefore ready too.
  - The icon factory is session-wide: `DefaultCachingIconFactory` → `session.cachedReactionIconFactory()` → `CachedIconFactory`, a map from document to `shared_ptr<AnimatedIcon>` (`strip.cpp:577-605`). Every strip (hover pill, context menu, every chat) reuses the same decoded Lottie objects.
- **Hand-off when a pick is made**: `fillChosenIconGetIndex` grabs the current frame of the appear or select animation, and `computeOverSize` gives its 1.24× rect (`strip.cpp:237-249, 323-325`; `button.cpp:354-385`; `selector.cpp:954-972`). The fly-to-message animation then starts from exactly what the user saw.

## 4. Context-menu strip and the full selector

File: `history/view/reactions/history_view_reactions_selector.cpp`.

### 4a. Constants and geometry

`selector.cpp:46-52`:
- `kExpandDuration = 300`, `kScaleDuration = 120`, `kFullDuration = 420`
- `kExpandDelay = 40`
- `kAcceptClicksAfter = 300`
- `kDefaultColumns = 8`, `kMinNonTransparentColumns = 7`

`chat_helpers/chat_helpers.style:952-958, 516-524`:

| Token | Value |
|---|---|
| `reactStripHeight` | 40 px. The pill radius is 20 |
| `reactStripSize` | 32 px cell pitch (horizontal, no overlap) |
| `reactStripImage` | 26 px icon. Hover makes it about 32 px |
| `reactStripSkip` | 7 px left and right padding |
| `reactStripMinWidth` | 60 px |
| `reactStripExtend` | margins(21, 49, 39, 0). Extra room around the menu for the strip: it overhangs 21 px left and 39 px right of the menu and needs 49 px above it |
| `reactStripBubbleRight` | 20 px. The small "thought bubble" tail (`chat/reactions_bubble` + shadow icon, `chat_helpers.style:768-779`) sits under the strip, 20 px from its right end. It is flipped vertically when the menu opens upwards (`setBubbleUp`, `:624-629`) |
| `emojiPanMaxHeight / MinHeight / Radius` | 640 / 278 / 8 px |
| shadow | same `reactionCornerShadow` 4,8,4,8 and the same 32-frame `RoundAreaWithShadow` (`:255-258`) |

`AdjustMenuGeometryForSelector` (`:1252-1337`) widens the menu and adds top padding for the strip, plus the categories footer (36 px) or "about" text height. It also adds bottom padding when the menu is too short for the expanded panel. Expansion therefore never has to move the window, except in the "special expand top skip" case, where the menu opens upward.

### 4b. How many reactions and in what order

- **Columns** (`countWidth`, `:304-338`):
  - `desiredColumns = max(ceil((menuWidth + 60 − 14)/32), 7)`, capped by the menu's `widthMax`.
  - `columns = min(possible, recentCount + (customAllowed ? 1 : 0))`.
  - If not everything fits, or custom emoji are allowed, the strip shows the first `columns − 1` reactions plus an **expand chevron** (`AddedButton::Expand`, painted from `stripExpandDropdown` / `stripExpandPanel`: a round `windowBgRipple` circle with a down-chevron in `windowSubTextFg`, `strip.cpp:251-275`).
  - With a typical menu width this gives about 7 reactions + 1 chevron.
- **Order** (`Data::LookupPossibleReactions`, `data/data_message_reactions.cpp:180-323`):
  1. Concatenate **top** (server `getTopReactions`, limit 14, `:55`), then **recent** (`getRecentReactions`, limit 40, `:52`), then the full active list, de-duplicated (`:214-223`).
  2. Filter by what the chat allows (`:263-275`).
  3. Custom emoji are included only if `premiumPossible` and the chat allows "All".
  4. Move to the front: the extra favourites, then the **favourite (quick) reaction** (`:297-317`).
  5. In the context menu, `paidInFront = true` (`selector.cpp:1352`), so the paid ⭐ reaction, if enabled, is moved to position 0 (`:318-320`).
  - If the message already has the per-chat maximum of unique reactions, only reactions already on the message are offered (`:238-254`).
- The hover pill uses the same list without `paidInFront` (`button.cpp:863`).

### 4c. Appear: the strip unrolls with the menu

- `Ui::PopupMenu` show animation: `showDuration = 200 ms`, and `duration = 150 ms` for the hide fade (`lib_ui/ui/widgets/widgets.style:985-997`).
- `PanelAnimation` (`widgets.style:931-943`; `lib_ui/ui/effects/panel_animation.cpp:325-352`), all **easeOutCirc**:
  - width starts at 0.5 and finishes at 60 % of the duration
  - height starts at 0.3 and finishes at 90 %
  - opacity starts at 0.2 and finishes at 30 %
- The selector subscribes to `menu->showStateValue()` (`selector.cpp:1427-1444`). While the menu appears, `paintAppearing` (`:552-608`) draws the strip clipped to a width that grows from one cell (`2·7 + 32 = 46 px`) to the full width (`countAppearedWidth`, `:548-550`), driven by `widthProgress × heightProgress`. The pill outline follows that width (`overlayExpandedBorder` with radius 20). The opacity follows the menu's.
- `countWidth` calls `clearAppearAnimations(false)` (`:335`), so **every** icon, including the first, plays its **appear Lottie** at the moment the unrolling clip reaches it. The result is a left-to-right ripple of icons "popping" in.
- Once the menu has appeared, the background is cached in `_paintBuffer` and the widget is lowered under the menu (`:517-545`, `paintCollapsed` `:647-665`).

### 4d. Hover and click in the menu strip

- Mouse move → `lookupSelectedIndex` (x / 32) → `Strip::setSelected` (`:862-903`). This gives the same 1.24× scale and one-shot select Lottie as in §3, plus the pointer cursor.
- There is no hover background: `overBg: transparent` in `userpicBuilderEmojiPan` (`chat_helpers.style:959-968`).
- Clicks fire on **release**, on the same cell as the press (`:912-952`).
- A right-button release within 300 ms of the selector appearing is ignored (`kAcceptClicksAfter`, `:929-933`). That stops the release of the right-click that opened the menu from picking a reaction.
- On Linux/Unix, a press-drag-release with the right button that ends on the strip does pick, menu-drag style (`:934-941`).
- A pick fires `chosen`; the menu hides and `reactionChosen` runs (`:1361-1365`).

### 4e. Expanding: strip → full emoji panel

`expand()` (`:991-1047`) runs on a click of the chevron:

1. Fire `willExpand` and preload `centerIcon` + `aroundAnimation` for all recent reactions (`:974-989`).
2. Resize the widget to its final height right away (min(parent space, max 640 or minimalHeight)), and grow upward by `_topAddOnExpand` if it opens downward (`:998-1027`).
3. `createList()` builds the real `EmojiListWidget` in a hidden `ScrollArea`, with footer and search (`:1059-1250`). `Ui::GrabWidget(_scroll)` warms its paint caches, and `prepareExpanding()` snapshots the search field (`emoji_list_widget.cpp:1589-1593`). `cacheExpandIcon()` snapshots the chevron.
4. **After `kExpandDelay = 40 ms`**, `_expanding` runs linearly from 0 to 420 over 420 ms (`:1036-1046`).

Each frame (`paintExpanding`, `:667-693`; `updateExpandingRects`, `:695-751`):
- **Geometry**: `t = min(elapsed/300, 1)`, `e = easeOutCirc(t)`. The outer rect grows up by `_topAddOnExpand × e` (room for categories) and down to the final bottom × e. The background is the 32-frame rounded-rect-with-shadow pattern, 9-slice filled (`FillWithImage`).
- **Corner radius**: 20 → 8 (`emojiPanRadius`), linear in `t` and quantized to 32 frames. This happens only when `customAllowed`; otherwise the radius stays 20, which keeps a "rounded" look for the plain recent grid.
- **About text** (tags hint) fades out as `(1−p)²`, with `p = elapsed/420`.
- **Categories footer** (`StickersListFooter::paintExpanding`, `stickers_list_footer.cpp:343-362`): revealed as its clip height grows. A 1 px `PlainShadow` separator sits under it. Its left and right inset follows the corner circle: `skip = r − √(c·(2r−c))` (`:729-734`).
- **Search field** (`EmojiListWidget::paintExpanding`, `emoji_list_widget.cpp:1595-1625`): the cached image slides down from `padding.top − searchHeight` to 0.
- **Emoji cells pop in** (`emoji_list_widget.cpp:2556-2570`):
  - Each cell computes `sum = y + max(min(y, W) − x, 0)` and `start = sum / maxSum − 0.3`. Its scale goes from 0 to 1 over 0.3 of the 420 ms, about **126 ms** each (`kAppearDuration = 0.3`, `:70`). The cell scale is passed as `CustomEmojiPaintContext.scale` (`:2225-2227, 2683, 2749, 2765`).
  - Row 0, the strip row, has start < 0, so it is fully visible immediately.
  - Lower rows appear in a **diagonal wave**: right cells appear before left cells, and top before bottom.
- **Chevron**: fades out as `1−p` and shrinks inward by `size/3 × p` on each side (`paintFadingExpandIcon`, `:768-782`).
- **Seamless hand-off for the strip reactions**: in the grid's recent section, the reactions that were in the strip are wrapped in `StripEmoji` (`:54-120, 176-201`). These draw with the **strip's own AnimatedIcon**, including any in-flight hover scale or select animation, until both the strip icon and the grid's custom emoji are in their default state. Only then do they switch to the grid's custom-emoji renderer, so there is no visible pop.
- **At 420 ms**, `finishExpand()` (`:807-830`) paints the final 8 px-radius background into the buffer, shows the real footer and `ScrollArea`, and calls `afterShown()`, which **steals keyboard focus into the search field** in FullReactions mode (`emoji_list_widget.cpp:1723-1730`). It also requests custom-emoji updates.

### 4f. Panel modes and premium gating

- **Mode** (`selector.cpp:219-223`):
  - `customAllowed` → `FullReactions`: search, category footer, all emoji, custom sets.
  - Else, if no effect stickers → `RecentReactions`: just the remaining allowed reactions, with no footer (`createFooter` returns null, `emoji_list_widget.cpp:1690-1696`). The height is limited to `minimalHeight`.
- **`customAllowed`** = chat allows "All" **and** `session->premiumPossible()` (`data_message_reactions.cpp:285-286`). This means "premium is available in this region", not "user has premium". Non-premium users still see custom sets:
  - Those sets are marked `premiumRequired = !session().premium()` (`emoji_list_widget.cpp:610-625, 1269-1270, 3853`). Sets longer than 3 rows are collapsed with a "+N" badge (`kCollapsedRows = 3`, `:69, 1745-1799, 2614-2621`).
  - Pressing a locked set's button fires `jumpedToPremium` (`selector.cpp:254` closes the menu) and opens the Premium screen with ref `infinite_reactions` (`emoji_list_widget.cpp:3025-3036`).
- **Tags** (Saved Messages): `customAllowed = premiumPossible`. The "about" text ("subscribe to tag…" or "add tag…") is shown above the strip (`ItemReactionsAbout`, `selector.cpp:1449-1461`).
- **Hover pill**: the expand button is disabled in source (`/*reactions.customAllowed ? Button::Expand : */Button::None`, `button.cpp:450-452`). The `expandChosen()` producer still exists but nothing subscribes to it. The hover pill never opens the grid.

### 4g. Keyboard and scroll

- **Hover pill**: there is no keyboard path at all. The mouse wheel is handled as in §2.
- **Context-menu strip**: there is no arrow-key navigation over reactions. Arrow keys drive the normal menu items. Esc closes the menu.
- **Expanded panel**: the search field takes focus automatically (FullReactions), and typing filters. `escapes()` from the search hides the menu (`selector.cpp:1137, 1367-1369`). The panel scrolls in a `ScrollArea` (`reactPanelScroll` or `reactPanelScrollRounded`, which has a thinner 8 px bar inset 14 px top and bottom to clear the rounded corners, `chat_helpers.style:972-980`). Custom emoji outside the visible range are unloaded (`emoji_list_widget.cpp:1640-1650`).
- **Platform fallback**: if translucent windows aren't supported, `useTransparency = false` (`:283`). The panel then becomes a flat rectangle with a 1 px line and no rounded or shadow animation (`:784-794`), and it grows the menu window instead (`setOpaqueHeightExpand`). macOS supports translucency, so it gets the rounded path.

### 4h. Not part of the chooser

`history_view_reactions_tabs.cpp` holds the "who reacted" list tabs (`CreateTabs`). It is not part of the chooser.

## 5. Easing reference (lib_ui/ui/effects/animation_value.cpp)

- `sineInOut(t) = −½(cos πt − 1)`, CSS `cubic-bezier(0.37, 0, 0.63, 1)` (`:31-35`)
- `easeOutCirc(t) = √(1 − (t−1)²)`, CSS `cubic-bezier(0, 0.55, 0.45, 1)` (`:75-85`)
- `linear` is used for the 420 ms expand master clock (sub-phases apply their own curves).

## 6. Binary evidence (installed build strings)

The build is stripped, so not finding a name doesn't mean it is missing. `grep -c` on `strings.txt`:

| Symbol / string | Found? | Evidence |
|---|---|---|
| `HistoryView::Reactions::Manager` (`7Manager`: ctor, `showButtonDelayed`, `stealWheelEvents`, `showContextMenu`) | yes, mangled | e.g. `Reactions7Manager17showButtonDelayedEvE3` |
| `Reactions::Button` (`6Button10applyState…ButtonState`) | yes, mangled | `Reactions6Button10applyStateENS…11ButtonState…` |
| `Unexpected: State in ReactionButton::ScaleForState.` | yes (lines 1462071, 2049008) | literal assert string next to the `history_view_reactions_button.cpp` path |
| `Reactions::Strip` (`loadIcons`, `waitMainReactionIcon`, `ReactionIcons`) | yes, mangled | `Reactions5Strip20waitMainReactionIconEvE3` |
| strip asserts `"main != nullptr"`, `"_mainReactionMedia->loaded()"`, `"media->loaded()"` | yes | next to the `history_view_reactions_strip.cpp` path (line 1462078) |
| `Reactions::Selector` (`expand`, `createList`, `updateExpandingRects`) | yes, 192 refs | `Reactions8SelectorEZNS3_20updateExpandingRectsEdE3` |
| `AttachSelectorToMenu`, `AdjustMenuGeometryForSelector` | yes, 36 / 4 | mangled |
| `StripEmoji` (anonymous namespace) | yes | `N11HistoryView9Reactions12_GLOBAL__N_110StripEmojiE` |
| `UnifiedFactoryOwner::factory`, `CachedIconFactory::createMethod` | yes | mangled lambdas |
| `Ui::AnimatedIcon` | yes, 144 | `2Ui12AnimatedIcon` |
| `RoundAreaWithShadow` | yes | `Unexpected: Values in RoundAreaWithShadow::fillWithImage.`, plus the `lib_ui/.../round_area_with_shadow.cpp` path |
| `panel_animation.cpp`, `animated_icon.cpp`, `emoji_list_widget.cpp` source paths | yes | lines 1471142, 1471769, 1460832 |
| `infinite_reactions` (premium ref) | yes, 2 | literal |
| `getTopReactions` / `getRecentReactions` | yes | TL names |
| `easeOutCirc`, `PanelAnimation` class name, lang keys (`lng_settings_chat_corner_reaction`, `lng_context_set_as_quick`), icon names `chat/reactions_bubble` | **not found** | expected: easing functions are inlined, lang keys and icons are compiled into resources, and the PanelAnimation class has no RTTI or assert string |

Build path prefix in the strings: `/Users/preston/Telegram/tdesktop/...`, which confirms the official macOS build of this source tree.

### Comparison with the 29 Oct Swift-client notes

`findings.md` (lines 43-77) covered the **Swift macOS client**, which is a different app. Its hover behaviour was never traced at runtime. The public TelegramSwift `AppMenuAnimatedImage` uses "idle first frame plus a once-policy Lottie on hover, with duplicate playback suppressed". tdesktop's `Strip` does the same thing: frame 0 at rest, the select animation plays once, and it is not restarted while playing or while the pointer stays on the icon. So both clients use the same pattern. tdesktop adds the 1.24× rasterized scale and the separate one-shot "appear" Lottie.

## 7. How to reproduce in React/CSS/Web Animations

This follows `research_notes/Chromium animation for React chat/react_animation_techniques.md`: animate only `transform` and `opacity` with WAAPI or CSS, set `will-change` from JS just around an animation, and honour `prefers-reduced-motion`.

| Telegram piece | Web technique |
|---|---|
| **300 ms rest-debounce before the pill shows** | One `pointermove` listener on the message list (delegated). Store `{msgId, x, y}` and `clearTimeout` + `setTimeout(show, 300)` on every move. Cancel on `pointerleave` of the bubble. Never set React state per mouse move: keep it in a ref and commit only when the timer fires. |
| **Load icons on hover-change, before show** | When `msgId` changes, call `preloadReactionAssets(list)` right away. Fetch the Lottie JSON (or `.webm`/`.webp` sprites), `decode()` the poster images, and create the player instances. The 300 ms debounce hides the latency. |
| **Session-wide icon cache (`CachedIconFactory`)** | A module-level `Map<reactionId, {poster: ImageBitmap, select: LottieAnimation, appear: LottieAnimation}>`, shared by the hover pill, the context menu and the panel. With `lottie-web` / `@lottiefiles/dotlottie-web` use a canvas renderer, with one offscreen canvas per icon reused across mounts. |
| **Static at rest = frame 0** | Render a `<canvas>` (or an `<img>` poster from `goToAndStop(0)` rendered once). The pill's quick-reaction image is just an `<img>`. |
| **States Hidden/Shown/Active/Inside, scale 1/3, 2/3, 1** | A `data-state` attribute on the pill. CSS `transition: transform 120ms cubic-bezier(.37,0,.63,1), opacity 120ms …` with `transform: scale(.333/.667/1)` and `opacity: 0/1/1`. Switch the duration to 150 ms between non-hidden states. Keep a hiding pill mounted until `transitionend`, like `_buttonHiding`. |
| **Active zone (10 px hysteresis)** | An invisible `::before` with `inset: -10px` on the pill, so pointer events count as "near". Once expanded, keep that inset hit area. |
| **25 ms expand debounce + vertical growth up/down, 300 ms / 250 ms easeOutCirc** | Fixed pill box. Grow a wrapper with `clip-path: inset(var(--top) 0 0 0 round 16px)` animated by WAAPI, `easing: 'cubic-bezier(0,.55,.45,1)'`, 300 ms open and 250 ms close. The content is laid out at full height inside it, so there is no layout per frame. Choose the direction from `getBoundingClientRect()` against the scroller viewport. |
| **Rounded pill + blurred shadow, pre-rendered** | Avoid animating `box-shadow`. Put the shadow on a separate child (`filter: drop-shadow` or a static `box-shadow`) and animate only its `transform`/`opacity`. Tokens: radius 16 → 18 (hover pill), 20 → 8 (panel); shadow ≈ `0 0.5px 3px var(--shadow)` over a 2.5 px-inflated shape. |
| **Edge fade masks proportional to hidden content** | `mask-image: linear-gradient(to bottom, transparent 8px, #000 32px, #000 calc(100% - 32px), transparent calc(100% - 8px))` on the scroll viewport. Change each side's mask strength with CSS variables updated in a passive `scroll` handler, `min(hiddenPx/24, 1)`, or use a scroll-driven animation (`animation-timeline: scroll(self)`) on Chromium. |
| **Wheel: max 2 icons per notch, vertical only** | `onWheel` on the pill (`passive:false`). If `|dy| > |dx|`: `preventDefault()`, `scrollTop += clamp(dy, ±56)`. Otherwise let it pass. Or use `overscroll-behavior: contain` with `scroll-snap-type: y mandatory` and a 28 px snap. |
| **Hover icon 1 → 1.24, 200 ms sineInOut, no neighbour shift** | `.icon { transition: transform 200ms cubic-bezier(.37,0,.63,1); } .icon:hover { transform: scale(1.24); }`. Render the canvas at 1.24× resolution all the time (`width = 26 × 1.24 × devicePixelRatio`) so the scale-up stays sharp, the same as tdesktop re-rasterizing. Neighbours stay in place with `position: relative; z-index: 1` on the hovered icon. |
| **Select Lottie plays once on enter, not restarted until finished and left** | Keep a per-icon ref `state = {playing, playedThisHover}`. On `pointerenter`: if `!playing && !playedThisHover && appeared`, call `anim.goToAndPlay(0)` with `loop:false` and set `playedThisHover = true`. On `complete`: `playing = false`, and if the pointer is not over the icon, `playedThisHover = false`. On leave: if not playing, `playedThisHover = false`. |
| **Appear Lottie once when an icon becomes visible** | An `IntersectionObserver` (root = the strip clip, `rootMargin: '-2px 0px'`) → `appear.goToAndPlay(0)` once. On fully leaving, reset to frame 0 so it replays, like `clearStateForHidden`. |
| **Context-menu strip unrolls left → right in sync with the menu (200 ms; width 0.5→1 over 60 %, height 0.3→1 over 90 %, opacity 0.2→1 over 30 %, easeOutCirc)** | WAAPI on the menu: `transform: scale(.5,.3) → scale(1,1)` with `transform-origin` at the click corner, plus `opacity`. The strip uses `clip-path: inset(0 calc(100% - var(--w)) 0 0 round 20px)` animated from 46 px to full width with the same easing. Start each icon's appear Lottie when the clip edge passes it: compute `delay_i = timeWhenClipReaches(x_i)` and schedule it with `setTimeout`, or watch with IntersectionObserver. |
| **Thought-bubble tail** | A small absolutely positioned SVG (or two circles) under the strip, `right: 20px`, flipped with `scaleY(-1)` when the menu opens upward. |
| **Ignore right-button release ≤300 ms after open** | Store `shownAt = performance.now()` on open. In `pointerup`, `if (e.button === 2 && now - shownAt < 300) return`. Pick on `pointerup` only on the cell where the press started. |
| **Expand chevron → panel (40 ms delay, 300 ms geometry easeOutCirc, radius 20→8, 420 ms total)** | Mount the full grid hidden (`visibility:hidden`, final size) on click, so it renders and decodes during the 40 ms. Then run one WAAPI group: the container goes from `clip-path: inset(top 0 bottom 0 round 20px)` to `inset(0 round 8px)` over 300 ms `cubic-bezier(0,.55,.45,1)`; the chevron gets `opacity 1→0` + `scale(1→.33)` over 420 ms linear; the search bar gets `translateY(-h→0)`. |
| **Diagonal staggered pop-in, 126 ms per cell** | Per cell `delay = max(0, (sum/maxSum − 0.3)) × 420 ms` with `sum = y + max(min(y, W) − x, 0)`. `el.animate([{transform:'scale(0)'},{transform:'scale(1)'}], {duration:126, delay, fill:'backwards'})`. Only animate cells in the first viewport (about 8×12), and skip row 0. |
| **Seamless strip → grid hand-off (`StripEmoji`)** | Reuse the **same DOM/canvas nodes** for the first-row reactions: render the strip icons inside the grid's first row (React key = reactionId, moved with a FLIP or one parent), so an in-flight hover or select animation isn't cut. |
| **Search autofocus after expand; Esc closes** | `onfinish` of the geometry animation → `searchRef.current.focus({preventScroll:true})`. Esc in search closes the menu. |
| **Premium gating** | Custom sets render with a lock badge and are collapsed to 3 rows with a "+N" chip. A click opens an upsell. The quick (hover) pill never opens the grid. |
| **Order** | `[paid? (menu only), favourite, extraFavourites…, top(14), recent(40), allActive]`, de-duplicated and filtered by what the chat allows. Strip = first `columns − 1` + chevron, where columns ≈ max(7, fit(menuWidth + 60)). |
| **Reduced motion** | `@media (prefers-reduced-motion: reduce)`: skip the debounce animation (keep the timers), set scale transitions to 0 ms, don't autoplay Lottie (stay on frame 0), and show the expanded panel with no stagger. |
| **Electron and browser** | All of the above stays on the compositor (transform, opacity, clip-path with WAAPI). Lottie canvases tick on the main thread, so cap concurrency: only the hovered icon's select animation plus the appear animations currently running. Pause canvases outside the viewport. |
