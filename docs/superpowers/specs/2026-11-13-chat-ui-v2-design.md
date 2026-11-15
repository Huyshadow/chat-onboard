# Chat UI v2: shared thread, split styles, canvas restyle, seen receipts

Date: 2026-11-13 · Branch base: `origin/main` (`b207d90`) · Design source: the "Chat UI redesign v2" canvas,
https://claude.ai/artifact/9DAubnxMWDZh6ZKzSHjqyc (Telegram × Zalo, ZaUI tokens; artboards Direct chat light, Group chat
dark, New chat dialog, Web at phone width). Read its `project/*.dc.html` files and
`project/ds/zauizalodesignsystem-c93c52/tokens.css` with the Artifact tool's read action.

## Intent

Bring the desktop (Electron) and browser chat clients to the Chat UI v2 canvas, and leave the UI code in a shape where
the next visual change is made once, not twice. Today the browser draws its own copy of the thread
(`renderer/web/BrowserThread.tsx`) next to the desktop one (`ConversationView` → `MessageRow` → `Composer`), and all
chat styling lives in one 1,572-line `chat.css`, so every visual fix is done twice and the two apps drift.

## Goals

1. One set of presentational thread components drawn by both apps.
2. Styles split per component; theme tokens renamed to the ZaUI vocabulary the canvas uses.
3. Both apps look like the canvas, including the fixes found while checking it:
   - group threads name the sender on the first bubble of a run, and each sender's avatar uses that sender's hue;
   - the date separator is real (Today / Yesterday / weekday / date), one per day, not a fixed "Today";
   - Send is `disabled` when there is nothing to send, not only greyed;
   - list filter tabs (All / Unread / Groups) and list rows are real buttons, reachable by keyboard;
   - New chat: checkbox and selected-people chips stay in sync; Close and chip-remove targets ≥ 44px;
   - an empty conversation list shows an empty state with a Start a chat action.
4. Receipts are real, Zalo style: your last message shows Sent → Received → Seen; in a group, "Seen by N" with the
   readers' avatars.
5. A harness guard so a Claude session cannot edit Postgres/Redis access code by accident.
6. A written proposal (no code) for replies/quote, reactions and typing, listing the Postgres/Redis changes they need.

## Non-goals

- Replies/quote, reactions and typing indicators in code. They need Postgres writes (`postgres/messages.go` only fills
  `ref_seq` for recall; `reaction_added` events have no writer) or Redis fan-out (typing). Proposal only.
- Any change to how the backend reads or writes Postgres or Redis: `backend/internal/core/adapters/{postgres,redis}`,
  `backend/internal/cs/adapters/redis`, `backend/migrations`. The owner reviews and applies those.
- New behaviour beyond the canvas (search redesign, settings, themes beyond light/dark/system).
- Attachments in the browser: it keeps its "open in desktop" line.

## Anti-goals (a failure even if it "works")

- Desktop and browser end up with different markup for the same thing again.
- The e2e suite is rewritten to fit the refactor instead of staying the safety net: selectors may be renamed in one
  mechanical commit, assertions may not be weakened.
- Fake controls in the real app (a reaction button that does nothing).
- A literal connection string in any file or message (existing `block-connection-strings.sh` rule).

## Constraints

- Shared components stay presentational: no `access`, IPC, Worker or IndexedDB imports (renderer README rule). Each
  platform adapts its data to the shared props in its own hook/container.
- `@renderer/features/chat/application/*` stays free of React and DOM.
- Light, dark and system themes keep working; the canvas's dark artboard is the reference for dark.
- Phone width (< 760px) keeps one pane at a time on desktop; the browser gains the same list/thread switch.
- Accessibility as the canvas draws it: real buttons and inputs, `aria-label` on icon buttons, text contrast ≥ 4.5:1.
- One stacked draft PR per step (CLAUDE.md), each based on the previous branch; `gh pr list --head <branch>` first.

## Approaches considered

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| A | Extract a shared thread, split CSS per component, then restyle once, then receipts | Biggest first step; afterwards every change is made once | **Picked by the owner** |
| B | Split CSS only, restyle both threads separately | Safer first step; every fix twice, duplication stays | Rejected |
| C | Rewrite on CSS Modules / Tailwind | Renames every class; the e2e suite selects by class | Dropped |

## Design (approach A), as stacked steps

### Step 0 — Harness guard (`chore/harness-db-guard`)

A `PreToolUse` hook on `Write|Edit|MultiEdit|NotebookEdit` (`.claude/hooks/block-db-adapter-edits.sh`, registered in
the root `.claude/settings.json` next to `block-connection-strings.sh`) that exits 2 when the target path is under
`backend/internal/core/adapters/postgres/`, `backend/internal/core/adapters/redis/`,
`backend/internal/cs/adapters/redis/` or `backend/migrations/`, with the message: "Postgres/Redis access is owner-
reviewed: write the proposed change into a doc and ping the user instead." Bash writes are also checked: a `Bash` matcher
refuses commands that redirect into, `sed -i`, `mv`/`cp`/`rm` onto, or `git apply` paths under those folders. A
small shell test feeds sample hook JSON and asserts block/allow.

### Step 1 — Shared thread (`refactor/shared-thread`)

New presentational components under `features/chat/presentation/components/thread/`:

- `ThreadHeader` — back button (optional, with unread count), avatar, title, subtitle (direct: presence; group:
  member count).
- `MessageList` — the `<ol>` with day separators and runs; takes `ThreadMessage[]`, a `renderExtra` slot for
  load-older on desktop.
- `MessageRow` — becomes platform-free: takes a `ThreadMessage`, one shared shape (key, mine, sender, body, ts,
  state, attachment view or text, receipt) that each app builds from its own desktop `ViewMessage` or browser
  `ChatViewMessage`, plus actions.
- `ComposerView` — the form, textarea, attach (optional), send; owns no access. Desktop `Composer` becomes a container
  around it (drafts, attachments); the browser passes its `ThreadControls`.

`ConversationView` (desktop) and `BrowserThread` (browser) become thin containers that map their data into these
props. Pure helpers (`dayKey`, `runsOf`, `toThreadMessage*`) go in `presentation/utils/` with unit tests. No visual
change in this step; e2e must pass unchanged except unifying `data-testid="web-message"`/`"chat-message"` into one
id, done as a mechanical rename in the same PR.

### Step 2 — Split styles and ZaUI tokens (`refactor/chat-css-split`)

As built (PR #155), after the owner's calls on 2026-11-13:

- `chat.css` splits into eleven files, one per area, next to its component (`components/{shared,shell,rail,attachment,
  new-chat,loading,login,presence}.css`, `components/thread/{thread,composer}.css`, `web/tab-notice.css`). `styles.css`
  imports `theme.css` and then every one of them in one explicit order; components do not import CSS. Narrow/medium
  media rules move with the area they change.
- `theme.css` renames tokens to the ZaUI names the canvas uses (`--background`, `--surface`, `--surface-selected`,
  `--surface-pressed`, `--divider`, `--text-primary`, `--text-tertiary`, `--brand`, `--danger`, `--success`,
  `--link`, …) and **keeps today's values**: "no visual change" and "copy the canvas values" conflict, so step 3 flips
  the values to the canvas's ZaUI `tokens.css` (copied by hand, no new npm dependency). There is no alias block: every
  consumer was rewritten in this step.
- No visual change: 30 Playwright pixel snapshots (light, dark by OS, dark by attribute) taken before and after were
  identical.

### Step 3 — Restyle to the canvas (`feat/chat-ui-v2-restyle`)

Desktop and browser together, from the shared components, for **both 1:1 and group** threads (every item below applies
to both kinds; only the subtitle and sender names differ):

- App rail in brand blue (desktop shell), account avatar, Messages with unread badge, theme and sign-out at the bottom.
- Conversation list: search + New chat, All / Unread / Groups tabs (`role="tablist"`, buttons; filter is pure UI
  state over the rows both apps already have), rows with avatar + online dot, title + time, preview + unread badge
  (99+ cap), selected row tint. Empty list: illustration-free empty state with a Start a chat button.
- Thread: header as above; day separators; bubbles (theirs: surface + card shadow; mine: selected tint + blue line),
  time and status inside the bubble; group sender name on the first bubble of a run in the sender's hue; avatar only on
  the last bubble of a run; failed send with Not sent · Retry · Discard; reconnecting banner from the existing status.
- Composer: attach, pill-shaped field, round send button, truly `disabled` when empty or blocked.
- New chat dialog: chips derived from the checked set; Close and chip-remove 44px targets; sheet below 560px.
- Browser at phone width: list/thread switch like desktop narrow mode, back button with unread count.
- Dark theme follows the Group-dark artboard.

### Step 4 — Receipts, Zalo style (`feat/seen-receipts`)

Owner's choice: Zalo style (Sent → Received → Seen, with "Seen by" in groups), not Telegram's single Seen tick.
Server side already sends `RECEIPT` (protocol v2, which both clients announce). Frontend only:

- `chat/adapters/server/protocol.ts` parses `RECEIPT` and the `receipts` snapshot on the last SYNC page per
  `ReceiptMsg` (`user`, `delivered_seq`, `read_seq`).
- The clients send `DELIVERED` (they send only `READ` today). A member's `delivered_seq` moves only when one of their
  devices sends `DELIVERED` (`cs/adapters/tcp/server.go` → `POST /delivered`); `READ` also raises it, so without this
  step a message would jump from Sent straight to Seen. Add a `delivered` command next to `read` in
  `chat/application/chat-engine.ts`, mapped to `FrameType.Delivered` in `chat/adapters/server/engine.ts`, and send it
  when other people's messages reach this device (a live push or a SYNC page), at most once per conversation per new
  highest seq, and again after reconnect like owed reads. Frontend only, so no Postgres/Redis change.
- The engine keeps, per conversation, a map `user → { deliveredSeq, readSeq }` for every other member it has heard
  from. Each cursor only moves forward (a stale receipt never undoes a newer one). Your own user is ignored. No member
  list is needed: a member with no receipt simply has not received or read anything yet.
- Desktop: carried over the existing chat IPC events; browser: a field on `ChatViewSnapshot`. Same shape on both.
- Works the same in **1:1 and group** chats (owner's requirement), in both apps. Shown on your **last** message only (Zalo shows the status once, under the newest message of yours):
  - pending → clock "Sending"; failed → existing Not sent · Retry · Discard;
  - sent, nobody has it yet → ✓ "Sent";
  - at least one other member has `deliveredSeq ≥ seq`, none read → ✓✓ "Received";
  - direct chat, the peer has `readSeq ≥ seq` → ✓✓ in brand blue "Seen" with the peer's small avatar;
  - group, N ≥ 1 members have `readSeq ≥ seq` → "Seen by N" with up to 3 reader avatars (initial + hue, as elsewhere)
    and "+K" for the rest; hover/`title` and an `aria-label` list the names.
- Pure helper `receiptFor(message, cursors, kind)` in `presentation/utils/` holds these rules and is unit-tested.
- If a backend change turns out to be needed, it must not touch the Postgres/Redis adapters; anything that does goes to
  step 5's doc instead.

### Step 5 — Proposal: replies, reactions, typing (`docs/chat-v2-backend-proposal`)

A doc only: for each feature, the wire change (frame/field), the Postgres or Redis change it needs, the migration, and
the client work. Owner reviews and applies the DB/Redis part; the client work is a later round.

## Testing

- Unit (vitest): `dayKey`/separators, runs and sender display, tab filters, chip/checkbox sync, receipt cursor rules,
  `RECEIPT` parsing.
- e2e (Playwright, existing suites in `frontend/tests`): must stay green at every step; new specs for tabs, day
  separators, disabled send, and Sent → Received → Seen (direct) / Seen by N (group) as the other users read,
  including "B is online but has not opened the chat → A sees Received; B opens it → Seen".
- Unit: the engine sends `DELIVERED` once per new highest seq and resends it after reconnect.
- Backend: untouched unless step 4 needs it; then `go test ./...` in `backend/`.
- Hook: shell test for block/allow cases.

## Left to the builder

- Exact component file names and prop shapes inside the boundaries above.
- Which e2e selectors to rename. Builder's call: any step that changes markup may carry one mechanical selector-rename
  commit for the e2e suite (class names and test ids may change with the DOM); assertions are never weakened or deleted.
- Spacing details where the canvas and real content disagree (long names, long messages): truncate titles, wrap bodies.
