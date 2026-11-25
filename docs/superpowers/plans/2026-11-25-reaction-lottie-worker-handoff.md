# Handoff — reaction animations on a ThorVG worker (25 Nov 2026)

**Read first:** `docs/superpowers/specs/2026-11-25-reaction-lottie-worker-design.md` (approved by the user 25 Nov).
**Worktree:** `chat-onboard/.claude/worktrees/reaction-lottie-worker` · branch `feat/reaction-lottie-worker` from
origin/main 8784b2c · `pnpm install` done in `frontend/`.
**Diagram:** `research_notes/2026-11-25-reaction-states-v2-animation.drawio` (main checkout, untracked; the user's
master file is `~/Downloads/Sequence-Chat Diagram for Onboard v2_final.drawio.xml`, page "State machines v2").

## Where we are
- Brainstorming done, design approved, builder check done and folded into the spec.
- **Next step: write the implementation plan** (superpowers:writing-plans) to
  `docs/superpowers/plans/2026-11-25-reaction-lottie-worker.md`, then execute it with **parallel agents**
  (the user asked for "multi working"). Nothing is implemented yet.

## User decisions (do not re-ask)
- Approach A: one ThorVG (dotlottie-web `DotLottie`, WASM) worker pool, one OffscreenCanvas per playing animation.
- Hover = small loop in the picker. Click = +1 and small play on the pill. Long press 400 ms = +1 at 400 ms and a
  big canvas play over the bubble, once. Receiver (message author) plays small, once per unread period, when the
  pill is on screen and the window is active; catch-up plays too; history-loaded reactions never play.
- 6 seeded reacts first (like, heart, haha, wow, sad, angry); the other 19 Telegram reacts later (need a server
  migration + bigger picker).
- Telegram files are stand-ins for the team's own custom (Lottie) animations: **not committed**; an import script
  copies them into a gitignored folder; layout `<key>/{idle.webp,hover.json,center.json,effect.json,activate.json}`
  is the drop-in contract.
- Receivers animating is a deliberate change from the old Zalo "no autoplay" rule.

## Code facts found while planning (saves you re-reading)
- **Picker / pill:** `frontend/src/renderer/features/chat/presentation/components/FramePicker.tsx`
  (`FramePicker` has a `playing` hover state already; `ReactChip` is the pill; `glyphOf` draws emoji).
  Used by `components/thread/MessageRow.tsx` (`RowActions.react(convId, seq, reactId)` is the tap path to follow
  end to end for any new action).
- **Seeded reacts:** `SEEDED_REACTS` in `frontend/src/shared/domain/chat-domain.ts:126`.
- **Worker loading pattern:** `features/chat/adapters/search/search-client.ts` (`?worker&url` +
  `trustedWorkerUrl` from `src/renderer/lib/trusted-worker.ts`).
- **CSP:** `src/main/adapters/security/csp.ts` — add `'wasm-unsafe-eval'` to `script-src` only.
- **dotlottie-web 0.82.1** (seen in `bench/animation-formats`): `DotLottieWorker` uses a blob worker + CDN wasm →
  unusable; ship `dotlottie-player.wasm` as a Vite asset and call `DotLottie.setWasmUrl()` inside our worker.
- **Engine:** `src/chat/application/frames.ts` (`createFrameEngine`). Events land in `commit()` (~line 510; `own`
  computed there; the `autoplayOnCatchup` mutant counts `playCalls` there). SYNC snapshots land in
  `observeMessage()` (~665). `restore()` merges stored state. Views built in `viewOf()` / `refresh()` (~240-262).
- **Per-message state:** `src/chat/application/react-rows.ts` (`MessageReacts`: rows, cleared, baseRev,
  reactionRev; `applyChange`, `applySnapshot`, `mergeStored`, `cloneReacts`). Counts only grow except by clear.
- **View types:** `frame-contract.ts` (`ReactsView`, `HarnessStats.playCalls` "must stay 0" comment at 31-33 →
  rewrite to: 0 plays on arrival; unplayed shown at most once per period). `src/shared/domain/chat-view.ts`
  (`ChatViewReacts`, `ChatViewMessage.sender`).
- **Engine store:** `frame-store.ts` (`FrameStore`, in memory; runtime writes through via
  `src/chat/adapters/storage/dal-store.ts`).
- **Hydration:** the engine starts empty each session. `frames-wiring.ts:228-243` `hydrate()` reads
  `durable.messageReacts()` and calls `engine.restore()`; the browser does the same via
  `browser-runtime.ts:170-178` `restoreReacts`. SYNC messages reach the engine via `frames-wiring.ts:194`
  `observe()`; RC-30 pruned reload via `reloadReacts`.
- **Durable stores:** SQLite `src/db/adapters/sqlite/schema.ts` (`SCHEMA_VERSION = 5`; add V6:
  `ALTER TABLE messages ADD COLUMN reaction_played_rev INTEGER NOT NULL DEFAULT 0; UPDATE messages SET
  reaction_played_rev = reaction_rev;`), message insert is `INSERT OR IGNORE` in `database.ts:123`, reactions in
  `sqlite/reactions.ts`. IndexedDB `src/chat/adapters/storage/indexeddb-schema.ts` (`CHAT_DB_VERSION = 3`; v4 step
  walks `messages` and sets `reactionPlayedRev = reactionRev ?? 0`), store in `indexeddb-store.ts`. Interface
  `src/chat/application/reaction-storage.ts` (`ReactionStorage`) — add `markReactionPlayed(convId, seq, rev)`.
- **"Seen":** `features/chat/application/conversation.ts:77` `seen()` is per conversation only → also need
  per-pill visibility (IntersectionObserver, ≥ 50%).
- **Tests:** vitest (`tests/unit/**` node, `tests/component/**` happy-dom; `frame-picker.test.tsx`,
  `desktop-reactions.test.tsx` exist). Engine scenarios style: `tests/unit/reaction/reference-receive.test.ts`
  (stub server + fake scheduler). Storage contract: `tests/contract/chat-persistence/reaction-storage.test.ts`.
  `pnpm test:reaction`. Playwright e2e in `tests/e2e/reaction/` (`animation-baseline.spec.ts`,
  `dal-ui-thread.spec.ts` measure long tasks and assert `playCalls == 0` — keep those passing).
  Memory note: clean build before e2e (`rm -rf .vite out .run`); reaction/* e2e failures are baseline.

## Receiver design detail settled while planning (the spec allows it; record in the plan)
- `MessageReacts` gains `playedRev`; `mergeStored` keeps the max. View gains
  `unplayed: { reactKey: string; rev: number } | null` = among rows by another member with `rev > playedRev` and
  count > 0, the newest rev (ties: larger count, then key).
- **Race guard:** `unplayed` stays null until the message's stored `playedRev` is known (restore() ran or
  markPlayed ran). The engine asks the wiring to hydrate a message when another member's change lands on an
  unhydrated one (new optional dep, e.g. `needStored(convId, seq)` → existing `hydrate()`).
- **Baseline:** set `reaction_played_rev` from the wire message's `reaction_revision` in the same `INSERT OR IGNORE`
  that first stores the message (so only new rows get it). Messages I send start at 0.
- Engine `markPlayed(convId, seq, rev)` → `FrameStore.markPlayed` → durable `markReactionPlayed` (max).
- Author filter lives in the page (`message.sender === viewer`), not the engine.
- Harness: no `seenPlays` stat needed; assert on `reactsOf().unplayed` + `markPlayed` (N taps → one unplayed;
  catch-up → unplayed; history → none; restart after played → none; new tap after played → unplayed again;
  `playCalls` still 0).

## Proposed task split (parallel waves)
| Wave | Task | Depends on |
|---|---|---|
| 1 | T1 anim protocol + pool client (`play()` → handle or null; caps 40 small / 1 big; reduced motion; stats) with fake-Worker unit tests | — |
| 1 | T4 assets: `frontend/scripts/import-reaction-assets.mjs` (mapping like→02, heart→01, haha→07, wow→14, sad→12, angry→11 from `~/Desktop/Onboarding_Project/telegram-lottie-v7.4.4/reactions/json` + `idle.webp`), gitignore `frontend/src/renderer/assets/reactions/`, `reactionAsset(key, file)` via `import.meta.glob`, static images in pill/picker/dialog | — |
| 1 | T6 engine: playedRev, unplayed, markPlayed, hydrate request, contract comment; reference tests | — |
| 1 | T7 durable: SQLite v6 + IDB v4 + `markReactionPlayed` + insert baseline; contract tests | — |
| 2 | T2 worker (`DotLottie` + bundled wasm, 30 fps, frame counts) + CSP change | T1 |
| 2 | T3 `<ReactionLottie>` component (static image + transient canvas, fallback on any failure) | T1, T4 |
| 3 | T5 sender UI: hover loop, click small, long press 400 ms big (swallow the following click; keyboard = click) | T3 |
| 3 | T8 receiver UI + plumbing: `ChatViewReacts.unplayed`, `RowActions.markReactionPlayed` through desktop (utilityProcess port) and browser (chat.worker), play on pill visible ∧ `seen()` | T3, T6, T7 |
| 3 | T9 perf e2e: 40 small + 1 big for 5 s; no long task > 50 ms, rAF ≥ 55, worker ≥ 25 fps each; skip when assets missing | T2, T3 |

Parallel agents: give each its own worktree branch off `feat/reaction-lottie-worker` and merge back per wave.
Per CLAUDE.md: stacked draft PRs per task/branch by default; run `gh pr list --head <branch>` first; never predict
PR numbers; never run `git stash`, `git reset --hard`, `git checkout .` (say so in every subagent prompt);
`set -o pipefail` when piping test output; no DB changes on Postgres (none needed here).
