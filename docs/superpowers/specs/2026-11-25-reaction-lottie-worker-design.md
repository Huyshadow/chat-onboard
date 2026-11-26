# Reaction animations on a ThorVG worker — design

Date: 25 Nov 2026 · Branch: `feat/reaction-lottie-worker` (from origin/main 8784b2c)
State machines: `research_notes/2026-11-25-reaction-states-v2-animation.drawio` (State machines v2 + animation)

## 1. Intent

Reactions today are emoji text. We want real reaction animations (Lottie) on the desktop app and the browser
build, drawn by **ThorVG off the main thread**, so typing, scrolling and sending never stutter while reactions
animate. The receiver must see the animation too: when someone reacts to my message, I see it play once when I
look at that message.

## 2. Goals, non-goals, anti-goals

**Goals**
- Sender (any member reacting):
  - Hover an emoji in the picker → that emoji plays a **small** animation in place. Nothing is sent.
  - **Click** an emoji → +1 tap (as today) and a **small** animation on the bubble's pill: Telegram Web's tap
    (`around` under `center`, centred on the pill icon and spilling over the pill; 25 Nov).
  - **Long press** (hold 500 ms; was 400, changed 25 Nov) on an emoji → +1 tap, sent at the 500 ms mark, and a
    **big canvas** animation (112 px) centred on the pill, played once. Releasing does nothing more. Holding past the end does not loop or send again.
- Receiver (author of the message):
  - A reaction by someone else plays a **small** animation on the pill **once per unread period**, at the moment
    the message is seen (C4 → C5). Taps that arrive while the reaction is still unread (C2–C5) only change the
    count. A reaction arriving after the message was played/read starts a new unread period (C6 → C2).
  - Reactions that came in while offline (catch-up) play once when seen, the same way.
- Every animation is drawn in **one shared Web Worker** running ThorVG (WASM) on OffscreenCanvas. The main thread
  only sends small messages (load / play / stop / dispose).

**Non-goals (this round)**
- The v2 engine from the sequence diagram (localStorage `pending_react`, `client_react_id`, device queue,
  `sync_cursor`/`verify_list`). We hook into today's engine (`frames.ts`); the hook points are the same in v2.
- "Read on another device" suppressing the play: no server signal for reaction reads exists yet.
- Notifications (C3), an unread-reaction badge or jump button.
- Telling the receiver whether the sender long-pressed (would need a protocol field). The receiver always gets small.
- A server-delivered react catalogue with animation files (`ReactRecord.animationPath`): files ship in the app.

**Anti-goals (a failure even if it "works")**
- Any frame drawn on the main thread, or a main-thread long task (> 50 ms) caused by animation.
- A send that waits on, or fails because of, an animation (worker or WASM failing must never block a tap).
- Old reactions replaying: on first load of a chat, on scroll back, after restart, or once per tap.
- Loosening CSP beyond the one directive below.

## 3. Constraints

- **CSP** (`src/main/adapters/security/csp.ts`): `worker-src 'self'`, `connect-src 'self'`, Trusted Types in prod.
  So: no `blob:` worker, no CDN WASM. Only change allowed: add `'wasm-unsafe-eval'` to `script-src`.
- dotlottie-web's `DotLottieWorker` builds its worker from a blob URL and fetches WASM from jsdelivr/unpkg →
  unusable as is. Use the plain `DotLottie` class inside **our own** module worker.
- Worker loading must follow the existing pattern (`search-client.ts`: Vite `?worker&url` + `trustedWorkerUrl`).
- Two runtimes: desktop (Electron renderer, engine in the "DeskFlow Chat" utilityProcess) and browser
  (engine in `chat.worker.ts`). The animation worker lives in the **page** in both; only views/changes cross over.
- Local DB changes: SQLite migrations are immutable → a new migration (schema v6). IndexedDB gets the matching
  version bump. No server or Postgres change.
- Test contract change: `HarnessStats.playCalls` is documented as "must stay 0" (receivers never animate,
  `frame-contract.ts:31-33`). This design changes that rule on purpose (user decision, 25 Nov). New rule:
  **0 plays on arrival** (live or catch-up); **at most 1 play per message per unread period**, only when seen.
  The `autoplayOnCatchup` mutant (plays on arrival) must still be caught. The old assertion is replaced by the
  new one, not removed.
- Zalo reference (`research_notes/zalo-pc-decisions-tradeoffs.md`): files kept on the device, decoded ahead; a
  missing file shows the static image. We keep that. We differ from Zalo on receiver autoplay (user decision).

## 4. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (picked)** | One shared ThorVG worker; **one OffscreenCanvas per playing animation**, inside the row / picker / overlay; disposed when done | Canvas scrolls with the DOM for free; measured 60 fps ×40 in the 23 Nov bench. A canvas can be transferred once, so each play makes a fresh canvas. |
| B | One full-window overlay canvas drawn by the worker (Telegram Desktop style) | One canvas, big effect can spill anywhere; but every scroll must stream positions to the worker and lags a frame behind the bubbles. |
| C | Native ThorVG addon in a utilityProcess | 1 MB/frame copies across processes, per-OS native builds and signing; no gain over WASM in a worker. |

The user picked A on 25 Nov.

## 5. Design

### 5.1 Animation worker (`reaction-lottie.worker.ts`)
- A pool of **2** module workers per page (round-robin per play), started lazily on the first play, loaded
  like the search worker. The page talks to the pool through one client, so the size can change later.
- Runs `DotLottie` (dotlottie-web, ThorVG software raster) with `setWasmUrl()` pointing at the bundled
  `dotlottie-player.wasm` (a Vite asset URL, same origin).
- Protocol (page → worker): `play { id, canvas: OffscreenCanvas, src, width, height, dpr, loop }`,
  `stop { id }`. Worker → page: `ended { id }`, `failed { id, reason }`. The canvas is transferred in `play`.
- Animation data is fetched once per file in the worker and cached in memory (small: ~25 files × ≤ 200 KB).
- Plays at **60 fps**, every frame of the 60 fps files (product floor is 50 fps, so halving to 30 is not allowed). Canvas pixel size = CSS size × dpr.
- Caps: at most **40 small** plays and **1 big** play (a new long press replaces the running big one) at
  once; beyond that a play is refused (`failed`) and the caller shows the static image. Realistic load is a few
  small plays plus at most one big: one person long-presses one emoji at a time. `prefers-reduced-motion: reduce` → no plays at all, static only.

### 5.2 Page side
- `useReactionPlayer()` / `<ReactionLottie>`: renders the static image (`idle.webp`) and, while playing, a
  `<canvas>` on top; transfers it via `transferControlToOffscreen()`, removes it on `ended`/`failed`/unmount.
- Any failure (worker didn't start, WASM blocked, file missing, cap reached) → static image, logged once. Never
  throws into the tap or send path.

### 5.3 Sizes and files

| Use | File | CSS size | Loop |
|---|---|---|---|
| Pill / picker static | `idle.webp` | pill / picker icon size | — |
| Picker hover (A1) | `hover` (`select_animation`) | picker icon size | while hovered |
| Click (A3 small), copied from Telegram Web's `ReactionAnimatedEmoji` | `around` (`around_animation`) under `center` (`center_icon`), two stacked canvases centred on the pill icon | `around` 104 px (6.5rem, fixed); `center` 1.9× the pill icon (26 px for 14 px) | once |
| Receiver (C5) | `center` (`center_icon`) | pill icon size | once |
| Long press (A3 big) | `effect` (`effect_animation`) under `activate` (`activate_animation`), two stacked canvases | 112 px square centred on the pill (~240 px, then 160 px, before the 25 Nov reviews) | once |

### 5.4 Assets
- Source: `~/Desktop/Onboarding_Project/telegram-lottie-v7.4.4/reactions/` (25 reactions, 7 files each; `json/`
  has the un-gzipped Lottie). Copy only what the six seeded reacts need into
  `frontend/src/renderer/assets/reactions/<key>/` as `idle.webp`, `hover.json`, `center.json`, `around.json`,
  `effect.json`, `activate.json`.
- Mapping of seeded keys to Telegram files: like → 02 Thumbs Up 👍, heart → 01 Red Heart ❤, haha → 07 Beaming
  Face 😁, wow → 14 Star-Struck 🤩, sad → 12 Crying Face 😢, angry → 11 Face with Symbols 🤬. (Telegram has no
  😆 or 😮; these are the closest.) Glyph text stays as fallback when an image fails.
- The pill and picker show `idle.webp` instead of the emoji glyph when present.
- **Scope: the 6 seeded reacts only** (user, 25 Nov). The other 19 Telegram reacts need a server migration and a
  bigger picker; later, separately.
- **Telegram files are stand-ins.** The team has its own custom animations that will replace them. So:
  - the Telegram files are **not committed**: `frontend/scripts/import-reaction-assets` copies them from the local
    folder into a gitignored `frontend/src/renderer/assets/reactions/`; a build without them shows the glyphs;
  - the folder layout (`<key>/idle.webp|hover.json|center.json|around.json|effect.json|activate.json`) is the **drop-in
    contract**: the custom files replace them by name, with no code change. Any of the animation files may be
    missing; that use then falls back to the static image (the big play falls back to `center` at big size; a click without `around` plays `center` alone);
  - the perf check (5.7) skips with a clear message when the folder is empty.

### 5.5 Sender wiring (`FramePicker.tsx`, `ReactChip`)
- Hover/focus: the existing `playing` state starts/stops a looping `hover` play on that emoji.
- Pointer down on an emoji starts a 500 ms timer; the emoji keeps growing while held. Pointer up before it →
  normal click: `onTap` + small play on the pill. Timer fires → `onTap` once + big play, and the bar plays out:
  the pressed emoji keeps growing (~2.6×) and fades while the rest of the bar fades over 220 ms, then the bar
  closes. The bar ignores the pointer meanwhile, so the following pointer up / click sends nothing.
- Pointer leave or cancel before 500 ms → nothing. Keyboard Enter/Space = normal click (no long press).
- The small play on a click targets the pill of that message (the bubble's `ReactChip`), so the chip needs a
  per-key anchor the picker can address (`data-react-key` on each icon).
- A6′ rejected: nothing extra; the play already ran, the pill falls back to the stored state as today.

### 5.6 Receiver wiring (play once per unread period)
- New local field per message: **`reaction_played_rev`** (SQLite schema v6 migration on `messages`, IndexedDB
  version bump, default 0).
- **Baseline:** when a message row is first inserted locally (history page, SYNC, DELIVER), set
  `reaction_played_rev = reaction_rev` of that first copy → nothing that was already there ever plays.
- **Unplayed** = a message I wrote whose `reaction_rev > reaction_played_rev`, where the newer state adds a tap by
  someone other than me. Both paths can raise it (builder writes it in one place the two share):
  - an applied event (`commit()` in `frames.ts`, live or catch-up page) that is `reaction_added`, not by me;
  - a SYNC snapshot (`observeMessage` / `applyReactSnapshots`) on an already-stored message, including the RC-30
    pruned-events reload. Long-offline reactions therefore still play once when seen (my call: matches the
    diagram's "launch / reconnect → C2").
  A snapshot and its event raising the same rev count once. The view carries `unplayed: { reactKey } | null`
  (the key whose count grew most recently; for a snapshot, the largest increase by another member).
- The page plays it when **that message's pill is on screen and the window is active** (diagram C4: "pill in
  view, window active"). That needs per-row visibility (IntersectionObserver on the pill, ≥ 50% visible) AND
  the conversation-level `seen()` from `conversation.ts:77`; `seen()` alone is not enough (it is per
  conversation). Then the page calls `markReactionPlayed(convId, seq, rev)` which stores
  `reaction_played_rev = rev` → C6. More taps arriving before that only change counts (one play).
  The harness gets a matching "pill visible" input.
- `reactions_cleared` / removal never plays. A later event with a higher rev starts a new period (C6 → C2).
- Harness: `playCalls` counts plays from **arrival**; must stay 0 (unchanged meaning for `autoplayOnCatchup`).
  Add a `seenPlays` stat and scenarios: N taps → 1 play when seen; catch-up → 1 play when seen; history load →
  0; restart after played → 0; new tap after played → 1 more.

### 5.7 Performance check
- An e2e/bench page with 40 small `center` plays + 1 big long-press play at once, asserting over 5 s:
  no main-thread long task > 50 ms (PerformanceObserver `longtask`), page rAF ≥ 55 fps, and the workers
  report ≥ 50 frames/s drawn per animation (counted in the worker, so dropped animation frames also fail).
  Note: the 23 Nov bench used 4 workers and 64 px cells and counted frame events, so it is a best case.
  Runs in the desktop build.

## 6. Parallel work streams (for the plan)

1. **Worker core** — worker, protocol, ThorVG/WASM bundling, CSP `'wasm-unsafe-eval'`, `<ReactionLottie>`.
2. **Assets** — copy + map the six reacts, static images in pill/picker/dialog.
3. **Sender UI** — hover, click small, long press big (depends on 1's component API, can stub it).
4. **Receiver play-once** — migration v6 + IndexedDB, engine `unplayed`, `markReactionPlayed`, seen hook,
   harness stats and scenarios.
5. **Performance check** — the 40× page and assertions (after 1).

Stream 1's protocol and component props (5.1, 5.2) are fixed here so 3 and 5 can start in parallel.

## 7. Left to the builder
- File/module names, exact CSS sizes, how the chip exposes per-key anchors.
- Whether the worker fetches JSON or receives it from the page.
- IndexedDB upgrade details, as long as both stores behave the same.
