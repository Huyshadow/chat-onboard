# Chat UI v2 Step 3: Restyle to the Canvas Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Draw both apps (desktop and browser) as the "Chat UI redesign v2" canvas draws them, for direct and group threads alike, by changing the shared components and the theme once.

**Architecture:** Task 1 flips the theme values to the canvas's ZaUI values (step 2 already renamed the tokens). Task 2 adds the pure helpers (day separators, run flags, list filters, unread text). Tasks 3-6 restyle one area each (thread, list, app rail and shell, New chat dialog) in its own stylesheet and shared component. Task 7 renames e2e selectors mechanically, adds the new specs, and takes the screenshots to compare with the canvas.

**Tech Stack:** React 19.3, plain CSS per area (step 2), vitest (`node` and `component` projects), Playwright e2e.

**Spec:** `docs/superpowers/specs/2026-11-13-chat-ui-v2-design.md` (Step 3 section), `docs/superpowers/specs/2026-11-13-chat-ui-v2-handoff.md` ("What step 3 must do with the tokens"). Design source: the canvas artifact (Main, Group-dark, New-chat, Mobile artboards and `ds/zauizalodesignsystem-c93c52/tokens.css`).

## Open calls for the owner (answer before Task 1)

The tasks assume the **recommended** answer to each.

1. **Account area.** The canvas has no top account header: its rail has only an avatar (title `huy · Desktop`), Messages, Theme and Sign out. Today the header shows the name, the platform tag, the device id and the connection dot, and 12 tests and e2e specs assert them (`.chat-header-name` ×5, `.chat-header-device` ×6, `.platform-tag` ×15). **Recommended (C):** the rail's avatar is a real button that opens a small account popover with exactly that content (name, platform tag, device id, connection text); tests that read those open it first, assertion text unchanged. Alternatives: **(A)** keep a slim top header beside the rail (fewest test edits, differs from the canvas); **(B)** rail only, name/tag/device as the avatar's tooltip (canvas-exact, but those assertions turn into `title` checks).
2. **Contrast.** The design requires text contrast ≥ 4.5:1, but several canvas pairs miss it: white initials on `green-60` (~3.6), `yellow-70` (~3.0), `red-55` (~4.0); the unread count on `danger` red-55 (4.3); "Not sent" in `danger` on a light surface (4.3). **Recommended:** meet 4.5:1 with the next darker ramp step (`green-70`, `red-70`, dark text on `yellow-40`, `red-60` for the badge fill, `red-70` for danger text), pinned by a unit test. Alternative: the canvas's exact values (~3.0-4.3:1 on those pairs).
3. **Message status.** The canvas draws a blue double tick on **every** sent message. Step 4 defines Sent (✓) → Received (✓✓) → Seen (✓✓ blue) on your **last** message only; a blue ✓✓ on a merely sent message would read as Seen. **Recommended:** step 3 draws only what exists today (Sending clock, Not sent · Retry · Discard) and leaves a status slot inside the bubble; the ticks arrive in step 4. Alternative: draw the canvas's ✓✓ now (misleading until step 4 lands).

## Rulings from the canvas and the design (no question needed)

- **No fake controls:** the thread header's "Search in conversation" and "Conversation info" buttons are not built (anti-goal). The rail's Messages item is a non-interactive current-page indicator with the total unread badge, not a button.
- **Font:** the system stack stays (the app loads no web font); the canvas's Roboto is not imported.
- **Copy stays:** dialog title "New conversation", "Find people", times in the user's locale. Only new strings are added (tabs, empty states).
- **Browser:** shows the same rail at wide widths (the Group-dark artboard is labelled Web). The browser already switches panes below 760px (`ChatLayout` sets `data-pane`), so `.chat:has(.chat-layout:not([data-pane]))` in `shell.css` is dead and is deleted.
- **Phone width (no artboard for the list):** the rail becomes a brand-blue top app bar on the list pane (avatar, "Messages", theme, sign out); the thread pane has the brand-blue header of the Mobile artboard, in both themes.
- **Banner:** stays on the bottom edge of the window, restyled as the canvas's `surface-highlight` strip.
- **Browser has no read state** (`knownFromLoaded` sets `unread: 0`): its Unread tab and rail badge are present but empty, with an empty state, never a blank list.
- **Token values (Task 1, 2026-11-14):** copied from the canvas's `tokens.css` (artifact version `1794535656-9cb7`). Two pairs the plan listed miss 4.5:1 with the exact values, so: `--text-on-color` is `white-a100` in light too (the canvas's `white-a95` blends to 4.43:1 on `--brand`); `--text-tertiary` (gray-60) on the light `--background` (gray-15) is 4.23:1, and the canvas forbids body copy on `background` in light, so muted text never sits on the light background directly. The contrast test checks it on `--surface` and `--surface-selected` only, and Task 3's day separator is a `--surface` chip. Sender names (`--hue-N-name`), which the test checks on `--surface` and `--background`, are blue-70, green-70, red-70, gray-100 (yellow has no step that reads), blue-80 and gray-70 in light, and blue-40, green-40, red-40, yellow-40, blue-30 and gray-50 in dark. `--text-secondary` keeps the canvas's gray-50 (3.1:1 in light), so Tasks 3-6 use `--text-tertiary` for any text the user must read.

## Global Constraints

- Shared components stay presentational: no `access`, IPC, Worker or IndexedDB imports; `application/*` has no React or DOM.
- Light, dark and system themes work; text contrast ≥ 4.5:1 (open call 2); real buttons and inputs, `aria-label` on icon buttons, 44px targets for Close and chip-remove, phone width (< 760px) is one pane at a time, the New chat dialog is a sheet below 560px.
- `--background` equals `WINDOW_BACKGROUND` in `src/main/adapters/shell/theme.ts` (the unit test pins it; both change together).
- Class names the e2e suite selects (`chat-message`, `chat-layout`, `chat-messages`, `chat-conv`, `chat-avatar`, `chat-body`, `chat-banner`, `chat-login`, `chat-signin`, `chat-skeleton*`, `chat-media`) and the `chat-message` test id are kept. Other selectors may be renamed in **one mechanical commit**; assertions are never weakened or deleted.
- Unit/component test conventions: `tests/unit/*.test.ts` (node), `tests/component/*.test.tsx` (happy-dom); there is no jest-dom: assert `(el as HTMLButtonElement).disabled`.
- Do not touch `backend/internal/core/adapters/{postgres,redis}`, `backend/internal/cs/adapters/redis`, `backend/migrations`.
- Clean build before e2e: `rm -rf .vite out .run test-results`. Baseline: 37 passed, 6 failed (`reaction/*`), 10 skipped; `web-chat.spec.ts` can flake once in a full run (re-run it alone).
- Commit messages end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`; always `git add` explicit paths.

## Review Focus

1. **Contrast ≥ 4.5:1 in light and dark** for every text/background pair the new CSS draws: avatar initials per hue, unread badge, sender names (dark), timestamps, placeholders, the selected-row tint, the phone header. → Task 1's token test; each task checks its own pairs.
2. **Day separators at the edges:** midnight (a message at 23:59 and 00:01), a 23- or 25-hour DST day, timestamp `0` and a timestamp in the future (the e2e fixtures use `ts = seq`, i.e. 1970), two messages with the same `ts`, an unsent/failed row between two days. → Task 2.
3. **Long and odd content:** a 60-character unbroken title, a very long group name, an emoji or non-Latin first letter as the initial, 100+ unread, no conversations, a conversation with no messages. → Tasks 3 and 4.
4. **Browser has no unread:** Unread tab and the rail badge empty but present, with an empty state. → Task 4, Task 5.
5. **Keyboard and phone width:** Tab order and focus ring through rail, tabs, rows, header, composer; pane switch hides the rail but Back stays reachable; no horizontal scroll at 320 and 390px; reduced-motion still works. → Task 7.

## File structure

All under `frontend/src/renderer/` unless noted. Step 2's per-area CSS files are where each area's styles change.

| File | Change |
|---|---|
| `app/theme.css` | canvas values in the three blocks; the ramp tokens components use; dead desktop-shell rules deleted |
| `features/chat/presentation/utils/thread-items.ts` (new) | `dayKey`, `dayLabel`, `threadItems` |
| `.../utils/rail-rows.ts` | `RailTab`, `filterRows`, `unreadText`, `totalUnread` |
| `.../components/thread/{MessageList,MessageRow,ThreadHeader,ComposerView}.tsx` + `thread/thread.css`, `thread/composer.css` | Task 3 |
| `.../components/ConversationRail.tsx` + `rail.css`, `presence.css` | Task 4 |
| `.../components/AppRail.tsx` (new) + `app-rail.css` (new), `ChatShell.tsx`, `shell.css`, `ChatPanel.tsx`, `ChatBody.tsx`, `web/WebChat.tsx`, `web/ChatLayout.tsx` | Task 5 |
| `.../components/NewConversationDialog.tsx` + `new-chat.css` | Task 6 |
| `tests/component/*`, `tests/e2e/*`, `tests/unit/*` | per task |

---

### Task 1: Canvas token values

**Files:**
- Modify: `app/theme.css`, `src/main/adapters/shell/theme.ts` (`WINDOW_BACKGROUND`), `tests/unit/theme-window-background.test.ts`
- Create: `tests/unit/theme-contrast.test.ts`

**Interfaces:**
- Produces: `theme.css` tokens with the values of the canvas's `tokens.css` (copied by hand, light in `:root`, dark in the two dark blocks): `--background --surface --surface-pressed --surface-selected --surface-highlight --surface-disabled --text-primary --text-secondary --text-tertiary --text-on-color --text-disabled --icon-primary --icon-tertiary --icon-on-color --brand --link --link-pressed --selected --danger --danger-pressed --success --warning --informative --divider --border --border-strong --border-selected --border-danger --shadow-card --shadow-popover --shadow-sheet`, `--radius-sm/md/lg/full` (8/12/16/9999), and the raw ramp tokens components use (`--blue-10…95`, `--red-55/60/70`, `--green-40/55/60/70`, `--yellow-40/60/70`, `--gray-10…100`, `--white-a*`, `--black-a*`). `--hue-0…5-bg` and `--hue-N-fg` become solid ramp colours with white (or dark, for yellow) initials, meeting 4.5:1 (open call 2): blue-55, green-70, red-70, yellow-40 (dark text), blue-80, gray-60; `--hue-N-name` is the lighter name colour in dark. Also `--danger-text` (words such as "Not sent": red-70 light, red-40 dark) and `--badge` / `--badge-fg` (the unread count: red-60 on white-a100 light; red-40 on black-a100 dark, as the Group-dark artboard draws it). Names with no ZaUI role (`--bg-subtle`, `--accent-*`, `--bubble-*`, `--online`, …) are removed when nothing uses them any more (grep each before deleting).
- `WINDOW_BACKGROUND` = `{ light: '#ebedef', dark: '#000000' }` (gray-15, black-a100).

- [ ] **Step 1: Write the failing tests.** `theme-window-background.test.ts`: change nothing in the test; it already compares `--background` with `WINDOW_BACKGROUND` (it must fail first once `WINDOW_BACKGROUND` is edited). `theme-contrast.test.ts` (new): parse `theme.css` (same block-finding helper as the existing test), resolve `var()` chains, and for each block (light, dark by OS, dark by attribute) assert contrast ≥ 4.5 for: `--text-primary` on `--surface`, `--background`, `--surface-selected`; `--text-tertiary` on `--surface`, `--surface-selected` (not `--background`: see the Token values ruling); `--text-on-color` on `--brand`; `--badge-fg` on `--badge`; `--link` on `--surface`; each `--hue-N-fg` on `--hue-N-bg` (N = 0…5); `--danger-text` (red-70 in light, red-40 in dark, the colour for error words) on `--surface`.

- [ ] **Step 2: Run them to see them fail.** Edit `WINDOW_BACKGROUND` first; `pnpm exec vitest run tests/unit/theme-window-background.test.ts tests/unit/theme-contrast.test.ts`. Expected: FAIL (values and `--danger-text` not there yet).

- [ ] **Step 3: Flip the values** in the three blocks of `theme.css` from the canvas's `tokens.css`; add `--danger-text`; keep the dark values defined twice. Delete the dead `.app-sidebar`, `.app-brand*`, `.app-tabs`, `.app-sidebar-footer`, `.app-info`, `.settings-panel*`, `.segmented*`, `.page-header`, `.card*` rules (no TSX uses them). The app will look half-restyled after this task; that is expected.

- [ ] **Step 4: Run** `pnpm exec vitest run tests/unit/theme-window-background.test.ts tests/unit/theme-contrast.test.ts && pnpm typecheck && pnpm lint && pnpm test`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): theme values from the ZaUI canvas tokens`.

---

### Task 2: Pure helpers

**Files:**
- Create: `.../utils/thread-items.ts`, `tests/unit/thread-items.test.ts`, `tests/unit/rail-filter.test.ts`
- Modify: `.../utils/rail-rows.ts`

**Interfaces:**
- Produces in `thread-items.ts`:
  - `dayKey(ts: number): string`: the local calendar day, `YYYY-MM-DD`.
  - `dayLabel(ts: number, now?: number): string`: `Today`, `Yesterday`, the weekday name (`toLocaleDateString([], { weekday: 'long' })`) for the previous 5 days, else `{ month: 'short', day: 'numeric' }` (with `year` added when it is not the current year). A `ts` after `now` reads `Today`.
  - `type ThreadItem = { kind: 'day'; key: string; label: string } | { kind: 'message'; message: ThreadMessage; first: boolean; last: boolean }`
  - `threadItems(messages: readonly ThreadMessage[], now?: number): ThreadItem[]`: a `day` item before the first message and wherever `dayKey` changes; `first`/`last` say where a run starts and ends. A run is the existing `continuesGroup` rule (same sender and side, both `sent`, ≤ 5 minutes) **and** the same day.
- Produces in `rail-rows.ts`: `type RailTab = 'all' | 'unread' | 'groups'`; `filterRows(rows: readonly RailRow[], tab: RailTab): RailRow[]`; `unreadText(n: number): string` (`'99+'` above 99, else the number); `totalUnread(rows: readonly RailRow[] | null, except?: number | null): number`.

- [ ] **Step 1: Write the failing tests** (all with an injected `now`, and `process.env.TZ` pinned to `UTC` for `dayKey` cases):
  `thread-items.test.ts`: `dayLabel` → `Today` for the same day, `Yesterday`, a weekday name for 3 days ago, `Nov 3` for 20 days ago, `Nov 3, 2025` for a past year, `Today` for a future `ts`, a defined string for `ts = 0`. `threadItems` → one `day` item then the message for a single message; a second `day` item exactly between 23:59 and 00:01; for three `sent` messages from one sender within a minute `first/last` are `[true,false] [false,false] [false,true]`; a sender change, a gap over 5 minutes, a `pending` row and a day change each end the run (`last: true`, next `first: true`); two messages with equal `ts` do not throw.
  `rail-filter.test.ts`: `filterRows` keeps unread rows for `unread`, only `kind === 'group'` for `groups`, all for `all`, `[]` for an empty list; `unreadText(0|1|99|100|1000)` → `'0' '1' '99' '99+' '99+'`; `totalUnread` sums, skips `except`, and is `0` for `null`.

- [ ] **Step 2: Run** `pnpm exec vitest run tests/unit/thread-items.test.ts tests/unit/rail-filter.test.ts`. Expected: FAIL (modules/exports missing).

- [ ] **Step 3: Implement** the signatures above (`dayKey` from local date parts; `threadItems` one pass using `continuesGroup` and `dayKey`).

- [ ] **Step 4: Run** the two files; then `pnpm typecheck && pnpm lint && pnpm test`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): pure helpers for day separators, runs and list filters`.

---

### Task 3: The thread

**Files:**
- Modify: `.../components/thread/{MessageList,MessageRow,ThreadHeader,ComposerView}.tsx`, `thread/thread.css`, `thread/composer.css`, `attachment.css`, `shared.css`, `web/BrowserThread.tsx`, `ConversationView.tsx`
- Test: `tests/component/thread-components.test.tsx`, `tests/component/chat-redesign.test.tsx`, `tests/component/web-chat.test.tsx`

**Interfaces:**
- Consumes: Task 2's `threadItems`, `unreadText`.
- Produces: `MessageRow` props `first: boolean; last: boolean` replace `continued` (attributes `data-first`, `data-last`, `data-mine`, `data-state`, `data-hue` stay); `MessageList` renders `<li class="chat-day" role="separator">` with the label for each `day` item (inside the `role="log"` list); `ThreadHeader` gains `backUnread?: number` (a badge on Back, `unreadText`, `aria-label` "<n> unread"; nothing when 0 or absent) and shows the presence dot beside the status line; `ConversationView` and `BrowserThread` accept and forward `backUnread?: number`. `showSenders` is `kind !== 'direct'` in both apps (the browser drops its "kept as today" `true`).

- [ ] **Step 1: Write the failing tests** (component): `MessageList` with a 2-day, 2-sender group fixture: one `role="separator"` per day with its label; the sender name shows only on the **first** bubble of a run and not in a direct chat; the avatar is visible only on the **last** bubble of a run (`data-last`); a row with `state: 'pending'` shows a "Sending" label inside the bubble and a failed row keeps Not sent · Retry · Discard (the browser row has Retry only); each bubble's time is inside the bubble; `ThreadHeader` with `backUnread={3}` shows "3 unread" on Back, `backUnread={120}` shows `99+`, `0` shows none; `ComposerView` Send is `disabled` for `''` and `'   '` and enabled for text.

- [ ] **Step 2: Run** `pnpm exec vitest run tests/component/thread-components.test.tsx tests/component/chat-redesign.test.tsx tests/component/web-chat.test.tsx`. Expected: FAIL for the new assertions only.

- [ ] **Step 3: Restyle and implement.** Row: bubble `--surface` + `--shadow-card` for theirs, `--surface-selected` + 1px `--blue-25` line for mine, radius 12, time (and the status slot of open call 3) floated into the bubble's last line; group sender name coloured by `--hue-N-name`; attachments and the file-upload card as in Group-dark. Header: 64px `--surface`, 40px hue avatar, title 16/22 weight 500, status 13/18 `--text-tertiary`; below 760px a `--brand` header with `--text-on-color` (Mobile artboard). List: day pill centred (`--surface` on dark, `--black-a10` on light), 24px side padding. Composer: pill field (`--surface-pressed` dark / `--background` light), 40px round Send (`--brand`, or `--surface-disabled`/`--text-disabled` when disabled), 44px at phone width, hint line kept. Keep the textarea (grows to 200px).

- [ ] **Step 4: Run** the three files, then `pnpm typecheck && pnpm lint && pnpm test`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): restyle the thread to the canvas`.

---

### Task 4: The conversation list

**Files:**
- Modify: `.../components/ConversationRail.tsx`, `rail.css`, `presence.css`, `loading.css`, `ChatBody.tsx`, `web/ChatLayout.tsx`
- Test: `tests/component/conversation-rail.test.tsx`, `tests/component/presence-ui.test.tsx`, `tests/component/chat-redesign.test.tsx`

**Interfaces:**
- Consumes: `RailTab`, `filterRows`, `unreadText`.
- Produces: `ConversationRail` renders a `role="tablist"` named "Filter conversations" with three `role="tab"` buttons (All, Unread, Groups; `aria-selected`), the tab held in component state (default All; the rows prop is unchanged); rows keep `<button aria-current>`; time colour `--selected` when unread; the unread badge on `--danger`-family fill with `unreadText`; empty states: no rows at all → "No conversations yet." plus a **Start a chat** button calling `onNew`; the Unread or Groups tab with no matches → "No unread conversations" / "No groups yet". Search keeps working across all tabs (hits replace the list as today).

- [ ] **Step 1: Write the failing tests:** three tabs with `aria-selected`, reachable by Tab, switching with click and Enter/Space; Unread shows only rows with `unread > 0`, Groups only `data-kind="group"`; row `unread: 150` shows `99+`; empty list shows the Start a chat button and clicking it calls `onNew`; an Unread tab with no unread rows shows "No unread conversations"; a 60-character unbroken title keeps the row one line (`title` row element has the truncating class and the full text in `title`-free DOM); the existing presence dot tests still pass.

- [ ] **Step 2: Run** the three files. Expected: FAIL for the new assertions only.

- [ ] **Step 3: Implement** the tab state and empty states in `ConversationRail`; restyle (`--surface` list, 48px hue avatar, title 15/20 weight 500 + time 12 condensed, preview 14/18 `--text-tertiary`, selected row `--surface-selected`, row hover `--surface-pressed`, 36px search field and ghost New chat button, tabs 40px high with a 2px `--brand` underline on the selected one). The presence dot moves to the avatar's bottom-right as in Main.

- [ ] **Step 4: Run** the three files, then `pnpm typecheck && pnpm lint && pnpm test`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): conversation list tabs, empty states and canvas rows`.

---

### Task 5: App rail and shell

**Files:**
- Create: `.../components/AppRail.tsx`, `.../components/app-rail.css`, `tests/component/app-rail.test.tsx`
- Modify: `.../components/ChatShell.tsx`, `shell.css`, `ChatPanel.tsx`, `ChatBody.tsx`, `web/WebChat.tsx`, `ThemeMenu.tsx`, `tests/component/{chat-shell,theme-menu,tab-notice,chat-panel,chat-redesign,web-chat}.test.tsx`, `src/renderer/styles.css`

**Interfaces:**
- Consumes: `totalUnread`, `unreadText`.
- Produces: `AppRail` props `{ platform: Platform; device: string | null; name: string; initial: string | null; tone; statusState: string; statusText: string; statusTestId: 'chat-status' | 'web-status'; pending: number; unread: number; signedIn: boolean; busy: boolean; theme?: ThemeChoice; onThemeChange?(t: ThemeChoice): void; themeError?: string | null; onSignOut(): void }`. It renders `<nav aria-label="App">` with: the account **button** (`aria-label="Account: <name> (<Desktop|Browser>)"`, `aria-haspopup="dialog"`, opens a popover with the name, `PlatformTag`, device id (when known) and the status text; keeps the status element with the testid, `data-state`, the dot and the sr-only reading); a non-interactive Messages indicator (`role="img"`, `aria-label` "Messages, <n> unread" or "Messages") with the badge when `unread > 0`; the existing `ThemeMenu` (gear → theme popover) and the Sign out button at the bottom. `ChatShell` renders `AppRail` instead of the header (the `alwaysHeader` rule is kept: signed-out web still shows the account button without the avatar letter and the theme control); `ChatShell` gains `unread?: number` (default 0). `ChatBody` gains `onUnreadChange?(n: number): void`, called with `totalUnread(rows)`; `ChatPanel` keeps it in state and passes `unread` to `ChatShell`; `WebChat` passes 0.
- CSS: the grid becomes `64px | list | thread` with a bottom `notice` row; rail brand-blue in light, `--surface` with a `--divider` edge in dark; below 760px the rail is a top app bar on the list pane (brand blue; avatar, a "Messages" title, theme, sign out) and is hidden on the thread pane as the header is today; the dead web-stacking media rule is deleted.

- [ ] **Step 1: Write the failing tests:** `AppRail`: the account button's accessible name and that clicking it shows name, tag (`data-platform`), device and status text, and Escape returns focus to the button; Messages indicator has "Messages, 3 unread" and `99+` over 99, none at 0; Sign out calls `onSignOut` and is `disabled` when `busy`; `ThemeMenu` still opens and changes theme; status testid, `data-state` and the sr-only text kept; signed out with `alwaysHeader`: no Messages, no Sign out, the theme control present. Update `chat-shell.test.tsx` cases that read the tag/name/device so they open the account popover first (assertion text unchanged); add that a long display name and device sit in single-line truncating elements inside the popover.

- [ ] **Step 2: Run** the listed component tests. Expected: FAIL (AppRail missing; shell cases reference the new structure).

- [ ] **Step 3: Implement** `AppRail`, wire it into `ChatShell`, restyle `shell.css`/`app-rail.css`, add the `unread` flow in `ChatBody`/`ChatPanel`, register `app-rail.css` in `styles.css` after `shell.css`; restyle the banner (`--surface-highlight`, warning icon) and tab-notice/login with tokens only.

- [ ] **Step 4: Run** all component tests, `pnpm typecheck && pnpm lint && pnpm test`. Expected: PASS (e2e selectors are handled in Task 7).

- [ ] **Step 5: Commit** `feat(web): app rail with account popover, and the canvas shell`.

---

### Task 6: New chat dialog

**Files:**
- Modify: `.../components/NewConversationDialog.tsx`, `new-chat.css`
- Test: `tests/component/new-conversation.test.tsx`

**Interfaces:**
- Produces: in group mode each result is a real checkbox row (`<label>` with `<input type="checkbox">`, avatar, name, handle, online dot where known) whose `checked` is derived from `picked`; the chips under the group name are derived from the same `picked` state, so they cannot disagree; the chip's remove button and the dialog's Close have a 44px hit area (visually the canvas's 24px/36px); direct mode keeps buttons that start the chat at once and the "Already chatting" tag; the sheet below 560px fills the window; footer: Cancel (closes) and Create group (`--brand`, `disabled` until 2 people and a name). No copy changes except Cancel.

- [ ] **Step 1: Write the failing tests:** checking a result adds exactly one chip and unchecking removes it; removing a chip unchecks its row (still visible in the results); a person already picked stays checked after a new search that returns them; Close and chip-remove are real buttons with `min` size 44px (`getBoundingClientRect` is zero in happy-dom, so assert the class that carries the 44px rule and check the pixel size in e2e, Task 7); Create group is `disabled` with one person and enabled with two and a name; Cancel closes.

- [ ] **Step 2: Run** `pnpm exec vitest run tests/component/new-conversation.test.tsx`. Expected: FAIL for the new assertions only.

- [ ] **Step 3: Implement and restyle** per the Interfaces (the canvas's New-chat artboard: 16px radius, `--shadow-popover`, `--black-a50` scrim, field with `--border-selected` focus ring).

- [ ] **Step 4: Run** the file, then `pnpm typecheck && pnpm lint && pnpm test`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(web): New chat dialog as the canvas draws it`.

---

### Task 7: e2e, screenshots, final gate

**Files:**
- Modify: `tests/e2e/*.spec.ts`, `tests/e2e/helpers.ts`, `tests/demo/auth-demo.spec.ts` (selectors only), `docs/superpowers/specs/2026-11-13-chat-ui-v2-handoff.md`
- Create: `tests/e2e/chat-ui-v2.spec.ts`

**Interfaces:**
- Produces: a helper `openAccount(page: Page): Promise<void>` in `tests/e2e/helpers.ts` (clicks the button named `/^Account:/`); every e2e read of the header's name, tag or device calls it first (**one mechanical commit**, assertion text unchanged).

- [ ] **Step 1: Mechanical commit.** Run `pnpm e2e`; for each failure caused by the removed header selectors (`.chat-header*`, `.platform-tag` in the signed-in shell), insert `openAccount(page)` or rename the selector; no assertion removed or loosened. Commit `test(e2e): reach the account details through the rail's account popover`.

- [ ] **Step 2: Write the new specs** in `chat-ui-v2.spec.ts` (web, fake chat server with several conversations, one group, messages on two days via the fake server's timestamps): the All / Unread / Groups tabs filter the list and one is selected at a time; the thread shows a day separator per day; Send is disabled with an empty field and enabled after typing; at 390 and 320px the list pane and the thread pane have no horizontal scroll (`scrollWidth <= innerWidth`) and Back returns to the list; Tab reaches rail buttons, tabs, a row, the composer in order; in New chat (group mode) checking two people shows two chips, Close and chip-remove are ≥ 44×44 px (`boundingBox`), and at 500px the dialog fills the window.

- [ ] **Step 3: Run them to watch them fail where a behaviour is new and then pass** (they run after Tasks 3-6, so any red here is a real defect): `pnpm exec playwright test chat-ui-v2`. Expected: PASS.

- [ ] **Step 4: Screenshots against the canvas.** Write a scratch spec (never committed; exclude via `git rev-parse --git-path info/exclude`) that signs in on web and desktop and saves PNGs for the four artboards' states: direct chat light (list + thread, 1440×900), group dark with a failed send and an upload, the New chat dialog with two chips, and the thread at 390×844 (and the list pane at 390×844). View each PNG and compare with the artboard markup (colours, spacing, what is drawn); fix differences in the owning task's CSS file; list remaining differences in the handoff.

- [ ] **Step 5: Final gate.** Delete the scratch spec; `rm -rf .vite out .run test-results && pnpm typecheck && pnpm lint && pnpm test && pnpm e2e`. Expected: unit/component green; e2e = baseline 37 passed + the new specs, 6 failed (`reaction/*`), 10 skipped.

- [ ] **Step 6: Handoff.** Update row 3 of the table and add "Step 3 result" (calls and answers, what changed per area, remaining differences from the canvas, what step 4 plugs into: the status slot in `MessageRow`, `ThreadMessage.receipt`); commit `docs(chat-ui-v2): handoff after step 3`.

### Hand-off to review and PR (not a code task)

Native method: one fresh reviewer on the whole branch (`git diff refactor/chat-css-split...HEAD`), told Review Focus 1-5. Then `gh pr list --head feat/chat-ui-v2-restyle --state all`, tell the owner what exists, push, and open a **draft** PR with base `refactor/chat-css-split` and "Depends on #155" (stacked-prs skill; PR body ends with the Claude Code attribution line).
