# Reactions on their own queue per device: handoff, 30 Nov 2026

**Short version.** A reaction tap today writes one `react` row per chat member into the per-user pts log (`user_updates`, cursor = `user_pts.pts`). In a full group that is up to 50 rows and 50 `user_pts` locks per tap, and those locks are the same ones messages need. Decision (user, 30 Nov): reactions leave the pts log and get **their own queue per device on the server, with their own cursor**. The tap itself stays one small transaction. Messages, recalls, reads and membership stay in the pts log. On the client, sending stays best-effort (`pending_reacts`, no rollback). **Nothing is built yet** except one edited test file. Base: `origin/v1/6-ui` (#230, the tip of the v1 stack).

Earlier the same day the plan was "pts 0, live push only, no queue". That was dropped: offline devices would never get the taps they missed.

## 1. Where the work is

- Worktree: `.claude/worktrees/onboard-v1-7`, branch `v1/7-reaction-best-effort` from `origin/v1/6-ui`. No upstream set, nothing pushed, no PR. `gh pr list --head v1/7-reaction-best-effort` was empty on 30 Nov.
- Only edit: `backend/internal/core/adapters/postgres/react_batch_test.go`. It expects no `react` rows in `user_updates`, no `user_pts` movement, and a `Members` list on each `ItemResult`. That still fits the new plan. **It does not compile until step 2 below is done.**
- Baseline before the edit: `go test -p 1 -count=1 ./internal/core/adapters/postgres ./internal/core/application/reaction ./internal/core/application/delivery` passed (postgres package 66 s).
- The main checkout still has its own uncommitted changes (`MessageRow.tsx`, a hook, two scripts). They were not touched.
- Stack for reference: #222 v1/1-sync (on main) → #223 → #224 → #226 → #227 → #228 → #229 → #230.

## 2. What the code does today (#230)

1. Tap → `REACT` frame. `tcp/server.go` `reactBatch` runs on the device's reader goroutine, spends the device bucket and the account window (`rl:react:acct:{user}`), then calls the core `POST /react_batch`.
2. `Frames.ApplyBatch` (`postgres/frames_apply.go`) is one transaction: lock messages sorted by `server_id` → decide each tap (`domain/reaction`) → write `message_reactions`, `react_ops`, an outbox row `(conv, server_id, 'react', rev)` → set `messages.reaction_revision` → `conversations FOR SHARE` + `activeMembers` → `appendUpdates(UpdateReact, …, members, 1, rev)` per applied tap (`user_pts` rows locked sorted, last).
3. After COMMIT: the ACK (`REACT_ACK_BATCH`, per item rev, count, pts), then `ReactScheduler` fan-out (`delivery/fanout.go` `DeliverReact`). The outbox sweeper redelivers (`postgres/outbox.go` `ClaimOutbox`, which looks the members' original pts up again).
4. The CS (`tcp/server.go` `deliver`, ~line 204) drops any update target with `Pts <= 0`. The push queue (`tcp/session.go` `queueEntry`, `seen`, `take`) is entirely pts-ordered.
5. Client (`frontend/src/chat/application/inbound-queue.ts`) `check(pts, update)` classifies by `start = update.pts - update.ptsCount`: dup, next or gap.

## 3. Decisions made

- **Reactions get their own queue per device.** It is separate from the pts log and has its own cursor per device. One entry is one reaction change: `(conv, server_id, rev, set)`. A newer rev for the same message replaces the older one on the client, so applying the same entry twice is harmless.
- **The tap transaction does not fan out.** It writes `message_reactions`, `messages.reaction_revision` and the outbox row, as today, but no `user_updates` rows and no `user_pts` locks. Appending to the member devices' queues happens after COMMIT, in the outbox fan-out, in batches.
- **The queue is limited.** It keeps entries until the device's cursor passes them, with a cap per device (size and age, numbers not chosen). A device that falls past the cap is told to reload, and it gets the current sets from the message history (history rows already carry `reactions` + `reaction_rev`, F8).
- **Live push carries the queue position.** Online devices apply it at once. On reconnect a device pulls from its cursor after the pts `getDifference`.
- **Offline author unread now works.** The device gets every change it missed from its queue, so the existing unread rules (C2–C5) can run on them. This closes the old open item about `reaction_played_rev`.
- A tap on a still-unsent message is rejected (the picker is disabled until the message is ACKed). This removes the F7 gate (`serverId: null`, `clientMsgId`, `mapMessage`).
- `pending_reacts` (localStorage) stays as the sender's own queue per device. It costs the server nothing.
- `react_read` keeps its row in the reader's own pts log (one row, my devices only).
- Migration 001 is applied and immutable. The `user_updates.kind` CHECK keeps `react` as an unused kind. **The new queue tables are a proposal for the user to apply**, not something to run.
- Protocol: new frames for the reaction cursor and pull mean a version bump (v10). Confirm with the user before bumping.

## 4. Plan, in order (tests first at each step)

1. **DB proposal (user applies).** New migration, roughly:
   - `device_react_queue (user_id, device_id, seq, conv_id, server_id, rev, created_at)`: one row per member device per reaction change. The set itself is read from `message_reactions` at pull time, so rows stay small.
   - A cursor per device, either kept by the client only (like pts) or also stored on the server so old rows can be deleted. See open item 3.
   - Where the list of a user's devices comes from (offline ones too) is **not checked yet**. Look at how sessions and `device_id` are stored before writing the migration.
2. **Core and Postgres.** `ApplyBatch` stops calling `appendUpdates` and `writtenUpdates`. `domain/reaction/result.go` `ItemResult` and `domain/chat/update.go` `ReactPush` carry `Members []string` instead of a pts map. `activeMembers` is still read in the transaction (no `FOR SHARE` needed). A replay returns the original rev with no pts. Also change `reaction/service.go` `PushOf` and `http/chat/frames.go` `ReactAckBatchToContract`.
3. **Outbox and fan-out.** `ClaimOutbox` takes the chat's current active members for a `react` row. The fan-out appends one queue row per member device in one batched insert, then pushes `REACT (seq, conv, server_id, rev, set)` to the online sessions.
4. **Pull API.** `getReactDifference(device, cursor)`, paged. Returns entries after the cursor, or "too far behind → reload" when the device is past the cap.
5. **CS.** A reaction push path in `tcp/session.go` that does not go through the pts `seen` / reorder buffer. `deliver` must stop dropping a `react` update for having no pts. Decide what plays the role of `SYNC_NEEDED` for this queue.
6. **Clients (TS only).** A reaction cursor in the local DB. `inbound-queue.ts`: a `react` push skips the pts `check()` and the 500 ms gap timer. Apply it if its rev is newer, and save the set and the cursor in one transaction (`committedPts` and `synced_id` stay as they are). On reconnect: pts `getDifference` first, then the reaction pull. `reactSetsOf` already keeps the newest rev per message. No reaction handling was found in `backend/internal/client` (Go terminal client). This was only grepped, not read.
7. **Client DB (schema v12, SQLite `frontend/src/db/adapters/sqlite/schema.ts` and IndexedDB `indexeddb-schema.ts`).**
   - `account_store` gets `react_seq` (IndexedDB `reactSeq`): the device's reaction queue cursor, next to `pts`. It moves only in the transaction that saves the sets it covers.
   - `conv_state` drops the old view columns `cursor` and `last_seq`. Their readers move: the chat-list head (`queries.ts:58-60`) uses the conv's `MAX(server_id)`, history paging (`queries.ts:142-151`) starts from `synced_id`, and `raiseHead` (`database.ts:193, 372`, `indexeddb-store.ts` `putConvRow`) goes away. Check that the head still shows a message received above a gap.
   - `conv_state` keeps `synced_id`, `history_from`, `unread` and `react_unread`. `messages` keeps `reaction_rev`, `reacts_base_rev`, `reaction_played_rev`, `reaction_seen_rev` and `reaction_other_rev`. Queue entries fill `reaction_other_rev`, so the badge works for changes made while the device was offline.
   - Older files are wiped and rebuilt, as for every client schema bump (dev builds only).
   - Diagram: the v1 Client DB (ERD) page also lacks `unread`, `react_unread` and the three `reaction_*_rev` columns that the code already has. Add them together with `react_seq`.
8. **Sender overlay.** Proposal (needs the user's OK): `REACT_ACK_BATCH` items carry the message's full set at that rev (the server already has it as `res[i].Set`). The client saves it like a push and clears the +1.
9. **Tests and docs.** Rewrite `TestDifferenceReactCarriesFullSetAndOp` (`difference_test.go`), which expects `react` log rows. Check `outbox_test.go`, `updates_test.go`, `fanout_test.go`, `scheduler_test.go`, `service_test.go`, `cs/adapters/tcp/reactbatch_test.go`, `cmd/chat/corewire/reacts_test.go`, `sweeper_test.go`, `proto` tests, and `frontend/tests/e2e/v1-reactions.spec.ts`. Update `backend/CLAUDE.md` (the invariant "each applied tap is a `react` update in every member's pts log"), the v1 spec `docs/superpowers/specs/2026-11-26-onboard-v1-design.md` (§6.6 sender rules, §8.8), `backend/docs`, and the v1 pages of the onboard diagram (Reaction Sequence Diagram, State machines, Client DB, High Level Design).

## 5. Open items for the user

1. Should the ACK carry the full set (step 8)? Recommended yes.
2. **Rows per tap go up, locks go away.** A tap in a 50-member group becomes about 50 × devices queue rows, written after COMMIT in one batch, in place of 50 log rows plus 50 locks inside the tap. Is that the trade you want?
3. Cursor and ordering. With one global sequence for `seq` (no lock), a row can commit after a higher `seq` is already visible, so a pull could skip it. Either keep a single fan-out writer (commit order = seq order), or only read rows older than a short margin. A counter per device keeps seqs contiguous, but it brings back a lock per member device. Recommended: a single fan-out writer and a global sequence.
4. Cap per device (rows and days) and what the device does past it (reload the open chats only, or all).
5. Where the PR goes: new branch on top of #230 (recommended, a stacked draft) or a rewrite of #226 to #228 in place. Per CLAUDE.md: stacked draft, run `gh pr list --head` first, and read the real PR number from the `gh pr create` output.
6. Measure before and after: a reaction flood in a 50-member group (rows per tap, `user_pts` lock wait, fan-out lag). No measurement exists yet on this stack.

## 6. How to resume

- `cd .claude/worktrees/onboard-v1-7/backend`; the `.env` exists only in the main checkout, so source it from there (never print it).
- Tests need Postgres and Redis up (`docker ps` showed both healthy on 30 Nov). Use `set -o pipefail; go test -p 1 -count=1 …` and check for skips before claiming coverage. The e2e suite needs a clean build first (`rm -rf .vite out .run`; `reaction/*` e2e failures are a known baseline).
- Do not run `git stash`, `git reset --hard` or `git checkout .`. Say so in every subagent prompt. Subagents on sonnet, at most 2 at once.

## 7. Sources

`docs/superpowers/specs/2026-11-26-onboard-v1-design.md` (§6.5, §6.6, §10 item 4 retention 7 days, F5, F6), `backend/migrations/001_init.sql` (`user_pts`, `user_updates`), `research_notes/2026-11-18-server-as-broker.md` (queue per device, caps, eviction).
