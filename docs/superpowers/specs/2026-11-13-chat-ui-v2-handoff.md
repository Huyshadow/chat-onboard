# Handoff: Chat UI v2 (updated 2026-11-14, step 3 planned, waiting on the owner's answers)

## Where things are

- **Worktree:** `.claude/worktrees/chat-ui-v2`, on `feat/chat-ui-v2-restyle`. The main checkout (`feat/chat-ui-v2`) is untouched
  and equal to `origin/main` (`b207d90`); work only in the worktree.
- **Checked 2026-11-14:** PRs #153, #154, #155 are open drafts, mergeable, with no review and no CI checks reported. Local and
  remote tips match for all three branches. The stack is 0 commits behind `origin/main`, so no rebase is needed.
- **Design doc:** `docs/superpowers/specs/2026-11-13-chat-ui-v2-design.md`. **Approved by the owner on 2026-11-13**, including the
  step 4 addition: the clients send `DELIVERED` (resend after reconnect; e2e "B online but not in the chat → Received; B opens
  it → Seen").
- **Design source:** the canvas at https://claude.ai/artifact/9DAubnxMWDZh6ZKzSHjqyc. Read `project/*.dc.html` and
  `project/ds/zauizalodesignsystem-c93c52/tokens.css` with the Artifact tool's read action.

| Step | Branch | Base | State |
|---|---|---|---|
| 0 harness guard | `chore/harness-db-guard` | `main` | Built, pushed, **draft PR #153**. 22/22 hook tests pass |
| 1 shared thread | `refactor/shared-thread` | `chore/harness-db-guard` | **Built, pushed, draft PR #154** ("Depends on #153"). Reviewed; one fix applied |
| 2 CSS split + ZaUI tokens | `refactor/chat-css-split` | step 1 | **Built, reviewed, pushed, draft PR #155** ("Depends on #154"; plan: `docs/superpowers/plans/2026-11-13-chat-ui-v2-step2-css-split.md`) |
| 3 restyle | `feat/chat-ui-v2-restyle` | step 2 | **Plan written** (`docs/superpowers/plans/2026-11-13-chat-ui-v2-step3-restyle.md`, 7 tasks). Branch is local only (not pushed, no PR). No code yet: **blocked on 3 owner calls** (see Next action) |
| 4 receipts | `feat/seen-receipts` | step 3 | Not started |
| 5 backend proposal doc | `docs/chat-v2-backend-proposal` | step 4 | Not started |

Each step gets its own plan in `docs/superpowers/plans/` when it starts, because each one builds on code the previous step
changes. Step 1's plan (done): `docs/superpowers/plans/2026-11-13-chat-ui-v2-step1-shared-thread.md`.

## What the owner decided

| Decision | Choice |
|---|---|
| Scope | Refactor **and** restyle the UI to the canvas, on desktop and browser |
| Approach | **A**: shared thread components → CSS split + ZaUI tokens → restyle once → receipts |
| Backend | Allowed, but **no change to Postgres/Redis access** (`core/adapters/{postgres,redis}`, `cs/adapters/redis`, `migrations`). The step 0 hook blocks these once this checkout's settings load it |
| Replies, reactions, typing | **Not built.** They need Postgres/Redis, so step 5 is a proposal doc for the owner to apply |
| Receipts | **Zalo style**, in **both 1:1 and group**: Sent → Received → Seen (1:1: peer avatar; group: "Seen by N" + reader avatars), on your last message only |
| Kinds | Every UI change applies to 1:1 and group threads alike |
| PRs | One stacked draft PR per step (CLAUDE.md); run `gh pr list --head <branch>` first |
| Step 1 calls | Accepted: browser adopts the desktop row (no Discard, sender names kept in direct chats until step 3); browser textarea `readOnly` while sending; day separators, first-of-run sender name, back-button unread count → step 3; `ThreadMessage.receipt` → step 4 |
| Execution method | **Native** (`superpowers:executing-plans`): all tasks inline, then one fresh reviewer on the whole branch. Worked well for step 1; keep it unless the owner says otherwise |

## Step 1 result (PR #154)

- `presentation/utils/thread-message.ts`: `ThreadMessage`, `fromViewMessage` (WeakMap-cached, key = `rowKey`),
  `fromChatViewMessage(m, user)` (a failed row keeps `clientMsgId = key` even when `user` is null).
- `presentation/components/thread/`: `ThreadHeader`, `MessageList` (`role="log"`, `aria-label="Messages"`, `extra` slot for
  LoadOlder, `emptyText`), `MessageRow` (moved here; Discard only when `actions.discard` exists; Retry/Discard `disabled={busy}`),
  `ComposerView` (`<form className="chat-composer">`, Send `type="submit"`, Attach only with `onAttach`, IME-safe Enter).
- `ConversationView`, `Composer`, `web/BrowserThread.tsx` are containers now. Test id is `chat-message` everywhere.
- Deferred minors from the review (owner decides): browser rows re-render on every snapshot (`useMemo` the converted list on
  `[snapshot.messages, selected, snapshot.user]` and the actions on `[act]`); no Safari `keyCode 229` IME test.

## Step 2 result (branch `refactor/chat-css-split`)

- **Owner's calls (2026-11-13):** keep today's values under the ZaUI names (the design's "no visual change" and "copy canvas
  values" conflict, so step 3 flips the values); import every split file from `styles.css` in one explicit order; no alias block
  (every consumer was rewritten, and `--surface`/`--selected` could not be aliases).
- **Split:** `chat.css` is gone. Eleven files, 255 rules before and after (verified by a rule-multiset check):
  `components/{shared,shell,rail,attachment,new-chat,loading,login,presence}.css`, `components/thread/{thread,composer}.css`,
  `web/tab-notice.css`. `styles.css` imports `theme.css`, then them in that order. Media rules travel with their area.
- **Tokens (values unchanged; 288 old→new comparisons equal in light, dark-by-OS and dark-by-attribute):**
  `--bg→--background`, `--surface-raised→--surface`, `--surface→--surface-pressed`, `--selected→--surface-selected`,
  `--fg→--text-primary`, `--muted→--text-secondary`, `--subtle→--text-tertiary`, `--accent→--brand`, `--accent-fg→--text-on-color`,
  `--focus→--border-selected`, `--shadow-sm/md→--shadow-card/popover`; new `--link` (links) and `--divider` (7 structural
  hairlines). Names ZaUI has no role for keep theirs (`--bg-subtle`, `--surface-hover`, `--accent-*`, `--bubble-*`, `--hue-*`, …).
  `--radius-*`, `--space-*`, `--text-xs…xl`, `--font` keep today's names and values.
- `tests/unit/theme-window-background.test.ts` pins `--background` to `WINDOW_BACKGROUND` (light, dark by OS, dark by attribute).
- **Proof of no visual change:** 30 Playwright pixel snapshots (login at 1280/700/390; thread at 1280/1000/390; New chat dialog at
  1280/500; desktop list and thread panes at 700; each in light, dark-by-OS and dark-by-attribute) taken at the unchanged base
  and compared after the split and after the rename: identical (tolerance 30 px). The spec was scratch and is not in the PR.
- e2e after step 2: **37 passed, 6 failed (reaction/*), 10 skipped**, same as step 1.

### What step 3 must do with the tokens
- Replace values in `theme.css` (three blocks) from the canvas's `tokens.css`: `--background` becomes the grey canvas (the canvas
  draws cards on it; today it is the white thread ground, and it must still equal `WINDOW_BACKGROUND`: change
  `src/main/adapters/shell/theme.ts` and the unit test together), `--surface`, `--surface-pressed`, `--surface-selected`,
  `--text-*` (ZaUI's secondary is *lighter* than tertiary; today `--text-secondary` is the darker one), `--brand`, `--link`,
  `--danger`, `--success`, `--warning`, `--border*`, `--divider`, `--shadow-*`, `--radius-sm/md/lg` (6/12/18 today, 8/12/16 in ZaUI).
- Today only 7 hairlines use `--divider`; split more `--border` uses between `--border` (controls) and `--divider` as the canvas needs.
- `theme.css` still has desktop-shell rules nothing uses (`.app-sidebar`, `.app-brand`, `.app-tabs`, `.card*`, `.settings-panel`,
  `.segmented`, `.page-header`: no TSX references them). Step 3 may delete them.
- If a pixel gate is wanted again: set the header's `.chat-header-device` text to a fixed string before each shot (random id;
  masking changes the width, `addStyleTag` is blocked by the page CSP), go Back to the list before opening New chat below 760px,
  and close the dialog with its Close button (Escape does nothing).

## Facts found in the code (so nobody re-checks them)

### Environment and tests
- A fresh worktree has no `node_modules`: run `pnpm install --frozen-lockfile` in `frontend/` first (≈10 s).
- **Before `pnpm e2e`, `rm -rf .vite out .run test-results` in `frontend/`.** Stale build output made `web-chat.spec.ts`
  fail at desktop sign-in ("Invalid account name or password") although the code was fine; a clean rebuild passed.
- e2e baseline on steps 1 and 2: **37 passed, 6 failed, 10 skipped.** (`web-chat.spec.ts` "ping and pong" flaked once in a full run, at desktop sign-in, and passed alone: re-run it alone before blaming a change.) The 6 failures are `tests/e2e/reaction/*` (they need
  `window.__reactionHarness`, which is in neither `main` nor this stack) and are expected. Skips: `web-auth-live`,
  `web-parity-live` (need `pnpm test:live` + local stack) and `reaction-goals` placeholders.
- No `@testing-library/jest-dom`: assert `(el as HTMLButtonElement).disabled`, not `toBeDisabled()`.
- `tests/component/chat-perf.test.tsx` mocks `components/thread/MessageRow` by path and counts renders by `props.message.key`.
  Move or rename `MessageRow` again → update that mock.
- Screenshot check without PIL: the e2e already writes `test-results/chat-layout-{desktop,web}-…/{wide,compact,dark}.png`,
  `chat-M8…/chat-media*.png` and `web-chat…/{desktop,browser}-pingpong.png`. Build the base branch in a temporary
  `git worktree add --detach <scratch> <base>`, run `chat-layout.spec.ts web-chat.spec.ts` there, and compare by eye.
  On desktop `compact` = `wide` (the spec resizes only the web page). Hashes always differ (device id, overlay scrollbar).

### Code
- Desktop rows are `ViewMessage` (`application/history-model.ts`); browser rows are `ChatViewMessage`
  (`@shared/domain/chat-view.ts`). Both now go through `ThreadMessage`.
- Region labels: desktop `<section aria-label={title ?? `Conversation ${convId}`}>`, browser `aria-label="Conversation"`
  (`tests/component/presence-ui.test.tsx`). The list is `role="log" name="Messages"` in both (`tests/component/web-chat.test.tsx`).
- `continuesGroup` in `presentation/utils/model.ts` is the run rule (now typed on a `Pick<ThreadMessage, …>`). No day separators yet.
- Stack: React 19.3, vitest (`node` project: `tests/web`, `tests/unit`; `component` project: `tests/component`,
  happy-dom), Playwright e2e (`pnpm e2e`; live specs need `pnpm test:live` and the local stack).
- Both clients send `PROTOCOL_VERSION = 2` (`frontend/src/chat/adapters/server/protocol.ts`), so the server already
  sends `RECEIPT`. `chat/adapters/server/engine.ts` drops it today. Clients send only `READ`, not `DELIVERED` (step 4).
- `messages.ref_seq` exists, but `postgres/messages.go:133,194` fills it only for recall. The schema has
  `reaction_added`/`reaction_removed` events (`001_init.sql:561`) but no writer. Typing fan-out goes through Redis.

### For step 2 (CSS)
- `frontend/src/renderer/styles.css` imports `./app/theme.css` and then the eleven per-area stylesheets (order in "Step 2
  result" above). It is imported by `renderer/main.tsx` (desktop) and `renderer/web/main.tsx` (browser);
  `renderer/README.md` describes this order.
- (Done in step 2, see above.) `chat.css` was 1572 lines with 6 `@media` blocks; `app/theme.css` is 604 lines.
- Class names the shared thread components rely on (keep them): `chat-message`, `chat-bubble`, `chat-meta`, `chat-sender`,
  `chat-body`, `chat-time`, `chat-actions`, `chat-link`, `chat-failed`, `chat-thread-header`, `chat-back`, `chat-avatar`,
  `chat-messages`, `chat-pick`, `chat-older`, `chat-sentinel`, `chat-composer`, `chat-composer-bar`, `chat-attach`,
  `chat-send`, `chat-hint`, `chat-dock`, `chat-conv`; attributes `data-mine`, `data-state`, `data-continued`, `data-hue`, `data-kind`.

## Next action

1. **The owner answers the step 3 plan's three open calls** (the plan assumes the recommended answer to each):
   1. Account area: the canvas has no top header. Recommended **C**, the rail avatar opens an account popover with the name,
      platform tag, device id and connection text (A: keep a slim top header; B: rail only, details in the avatar's tooltip).
   2. Contrast: several canvas colour pairs miss 4.5:1. Recommended: use the next darker ramp step and pin it with a unit test
      (alternative: the canvas's exact values, about 3.0 to 4.3:1 on those pairs).
   3. Message status: the canvas draws a blue ✓✓ on every sent message. Recommended: step 3 draws only Sending and Not sent and
      leaves a status slot; the ticks arrive with step 4 (alternative: draw ✓✓ now, which reads as Seen before receipts exist).
2. Then execute the plan Native (Tasks 1 to 7), one fresh reviewer on the whole branch, `gh pr list --head feat/chat-ui-v2-restyle
   --state all`, push, and open the draft PR on `refactor/chat-css-split` with "Depends on #155".
3. Step 1's deferred minors still wait for the owner: browser rows re-render on every snapshot; no Safari `keyCode 229` IME test.
4. Step 2's deferred doc minors were fixed on this branch on 2026-11-14 (this handoff's `styles.css` fact, the design doc's Step 2
   section, `frontend/README.md` naming `web/tab-notice.css`). They reach `main` with step 3's PR, not with #155.

## Prompt for a fresh session

> In `.claude/worktrees/chat-ui-v2` (branch `feat/chat-ui-v2-restyle`), read
> `docs/superpowers/specs/2026-11-13-chat-ui-v2-handoff.md`, the design doc and
> `docs/superpowers/plans/2026-11-13-chat-ui-v2-step3-restyle.md`. My answers to its three open calls are: 1 = …, 2 = …, 3 = ….
> Update the plan if an answer differs from the recommended one, then execute it Native style (superpowers:executing-plans),
> then one reviewer on the whole branch, then open the stacked draft PR on `refactor/chat-css-split`. Don't touch the
> Postgres/Redis adapters or migrations.
