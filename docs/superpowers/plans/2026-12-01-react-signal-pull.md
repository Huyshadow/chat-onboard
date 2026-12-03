# Reactions: SIGNAL + pull Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Take reactions off the pts log: the sender gets counts in the ACK, everyone else gets a small `REACT_SIGNAL` and pulls current counts by `reaction_rev` over HTTP.

**Architecture:** Server applies a REACT batch one tx per message (rev + 1 per real change), answers with counts/mine/rev, then pushes `REACT_SIGNAL` through the existing fan-out envelope (no outbox, no `user_updates`). The CS throttles SIGNALs for big groups. Clients keep one rule everywhere (`rev ≤ local → skip`); the Page owns `pending_reacts` and the sender lane, the chat worker owns the pull queues and the §6 schedule, the stores (SQLite desktop, IndexedDB browser) apply a pulled state in one tx.

**Tech Stack:** Go (core HTTP + CS TCP, Postgres via pgx), TypeScript (Electron + browser, vitest, Playwright), SQLite (`node:sqlite`), IndexedDB.

**Spec:** `docs/superpowers/specs/2026-12-01-react-signal-pull-design.md` (commit fcefaf82) and the diagram copy `docs/superpowers/specs/2026-12-01-react-signal-pull-diagram.drawio.xml`. Where they disagree the diagram wins, except spec §2 (D1, D2) and §7 D4.

## Global Constraints

- Protocol **v10**, no dual path: `ProtocolVersion = 10`, `MinProtocolVersion = 10` (backend `proto/messages.go`), `PROTOCOL_VERSION = 10` (frontend `protocol.ts`).
- Frames: REACT (30) and REACT_ACK_BATCH (31) keep their numbers with the new payloads; REACT_READ (32) becomes reserved (CS answers bad_request); new **REACT_SIGNAL = 33** (S→C).
- Wire names are the diagram's, verbatim: `conv`, `ops`, `client_react_id`, `msg`, `op` (`add` | `clear`), `emoji`, `effect` (`"big"` only), `ids`, `status` (`OK` | `RATE_LIMITED` | `RETRY`), `retry_after_ms`, `msgs`, `rev`, `counts`, `mine`, `by`, `who`, `synced_at`, `latest_on_mine`, `queue`, `active`, `since`, `mode`, `max`, `LOG_EXPIRED`. `msg` is the int64 server_id, `emoji` is the react_key.
- No batch cap (D1): `ReactBatchMax` / `REACT_BATCH_MAX` are deleted; the 1 MiB frame cap is the only bound.
- Timings: flush 300 ms, 1 batch in flight per chat, ACK timeout 5 s, backoff 1, 2, 4 … ≤ 30 s ± 20 % jitter (or `retry_after_ms`), give up after 1 day (`PENDING_REACT_TTL_MS`), long press 400 ms, receiver: no debounce (2 Dec: it pulls at once, one pull in flight per chat, SIGNALs during it coalesce into one more; a failed pull of an open chat retries 1, 2, 4 … ≤ 30 s).
- SIGNAL: every commit for chats with ≤ 20 members; > 20: first at once, then ≤ 1 per 500 ms per (conv, socket), newest rev per msg, last effect per msg.
- Pull limits: ≤ 20 chats per call, ≤ 2 chats per snapshot call, snapshot `max` ≤ 200, ≤ 200 msgs per chat in a request.
- §6: first run 30 s after app start (after priority + resend), then every 10 min; due = `last_react_sync_at` > 24 h (null first), hard limit 2 d; ≤ 3 calls per run; log retention 7 d.
- No mobile client: the diagram's mobile rules are out of scope.
- No direct Postgres/Redis changes: the migration (Task 1.1) is written and tested on the test DB only; do not run `chat migrate` on the dev DB and do not mark PR 1 ready until the user approves the DB change request.
- Client schema bump wipes the local DB (existing pattern): SQLite `SCHEMA_VERSION` 11 → 12, IndexedDB `CHAT_DB_VERSION` 9 → 10.
- Shell: zsh, `set -o pipefail` when piping test output. Never `git stash`, `git reset --hard`, `git checkout .` (say so in every subagent prompt).
- No Zalo labels in code comments or docs.

## Calls this plan makes (spec silent; listed so a reviewer can reject them)

- **P1 One request shape for pull.** Every `POST /reacts/pull` body is `{queue?, mode?, chats:[{conv, active?, since?, max?, msgs:[{msg, rev}]}]}`; the spec's dirty-ids variant is `{chats:[{conv, msgs}]}`.
- **P2 Rejections ride beside `msgs`.** C1 becomes `rejected:[{client_react_id, code}]` on an OK ACK (a rejection is per op; `msgs` stays one result per msg).
- **P3 Rate limit after dedupe.** The CS still spends its buckets first, but on "over" it forwards the batch to the core with `over_budget_ms`; the core answers from react_ops when every op is already known (a replay) and `RATE_LIMITED` otherwise. That is how "dedupe runs before the rate limit" holds with the bucket at the CS.
- **P4 Replay answers current state.** A replayed op's msg result is the message's current rev/counts/mine (the client's rev rule makes that safe).
- **P5 Client counts storage.** `message_reacts` keeps the ERD columns; per message it holds one aggregate row per emoji with `user_id = ''` (the `counts`), one row per emoji in `mine` with `user_id = me`, and, on my messages only, one row per `who` entry with its `reacted_at`.
- **P6 Badge.** `messages.react_stale`: 0 fresh, 1 stale, 2 stale and someone else reacted on my message (SIGNAL `by ≠ me`). The chat badge counts my messages with `react_stale = 2`; opening the chat pulls them and sets 0.
- **P7 `pending_reacts` keeps `effect`** (a resend must be byte-for-byte the first batch).
- **P8 Not a member** → `{conv, status:"FORBIDDEN"}` in the pull response.

## Review Focus

- ACK lost, socket dropped, bucket empty at reconnect → the resend of an applied batch must get its first ACK, never `RATE_LIMITED` (Task 1.3 test `TestReactBatchOverBudgetReplayGetsAck`).
- A pull answer for a message this device does not store (deleted, history not loaded) → skipped, no error, the rest of the page applies (Task 3.1 test `applyReactState skips unknown messages`).
- A chat closes while its pull is in flight, more SIGNALs arrive → the answer still applies, the new ids become `react_stale`, no second pull for a closed chat (Task 3.2 test `closing a chat mid-pull marks later signals stale`).
- localStorage throws (private window, quota) → taps still send from memory (Task 2.1 test `pending works in memory when storage throws`).
- A pending op on a message recalled before it was sent → `rejected unknown_message`, op dropped, overlay cleared, no retry loop (Task 2.2 test `rejected op clears overlay and never resends`).

---

## Part 1 — PR `react-pull/1-server` (base: origin/main)

### Task 1.1: DB change request + migration 002

**Files:**
- Create: `backend/migrations/002_react_pull.sql`
- Modify: `backend/migrations/embed.go` (embed both files; `SQL = init + "\n" + reactPull`)
- Create: `research_notes/2026-12-01-react-pull-db-change-request.md`
- Test: `backend/internal/core/adapters/postgres/react_pull_schema_test.go`

**Interfaces:**
- Produces: `user_updates.kind` CHECK without `react`, `react_read`; index `message_reactions_by_user_time ON message_reactions (conv_id, message_seq, updated_at)` (for `latest_on_mine`); `react_ops.effect` dropped.

- [ ] **Step 1: Write the failing test** — `TestReactPullSchema`: after `migrations.SQL` runs, (a) `INSERT INTO user_updates (… kind='react' …)` fails with a check violation, (b) `react_ops` has no `effect` column, (c) the index exists, (d) running `migrations.SQL` twice succeeds (idempotent).
- [ ] **Step 2: Run** `cd backend && go test ./internal/core/adapters/postgres -run TestReactPullSchema -v` — Expected: FAIL.
- [ ] **Step 3: Write `002_react_pull.sql`**, idempotent like 001 (`DO $$ … IF EXISTS … $$`): delete `user_updates` rows of kind `react`/`react_read`, drop + recreate the kind CHECK without them, delete outbox rows of kind `react`, `ALTER TABLE react_ops DROP COLUMN IF EXISTS effect`, create the index.
- [ ] **Step 4: Run** the test — Expected: PASS.
- [ ] **Step 5: Write the change request note**: the four items of spec §4 (retention job, CHECK, index, effect column) + the row deletes, each with the SQL and why. End with "Not applied to the dev DB; waiting for approval."
- [ ] **Step 6: Commit** `feat(db): react pull migration 002 (change request, not applied)`.
- [ ] **Step 7: Tell the user** the change request is ready and wait for a yes before Part 1's PR leaves draft.

### Task 1.2: Domain — clear one emoji, empty clear is OK

**Files:**
- Modify: `backend/internal/domain/reaction/react.go`
- Test: `backend/internal/domain/reaction/react_test.go`

**Interfaces:**
- Produces: `Item.ReactKey` may be set on `OpClear` (= that emoji only); `ItemState.HasReactKey bool` (actor has this emoji on the message); `Decision{Status: StatusOK, Write: false, Rev: s.Revision}` for an empty clear; `CodeNothingToClear` deleted; `MaxBatch`, `MaxReadItems`, `EffectTap/EffectBig` kept (effect still validated, only not stored).

- [ ] **Step 1: Write failing tests**
```go
func TestDecideClearEmojiWithNothingIsOKSameRev(t *testing.T) {
	d := Decide(ItemState{Conv: 1, Member: true, Exists: true, Revision: 5}, Item{ClientReactID: "r", ServerID: 9, Op: OpClear, ReactKey: "heart"})
	if d.Status != StatusOK || d.Write || d.Rev != 5 { t.Fatalf("%+v", d) }
}
func TestDecideClearEmojiWrites(t *testing.T) {
	d := Decide(ItemState{Conv: 1, Member: true, Exists: true, Revision: 5, HasReactKey: true}, Item{ClientReactID: "r", ServerID: 9, Op: OpClear, ReactKey: "heart"})
	if !d.Write || d.Rev != 6 { t.Fatalf("%+v", d) }
}
func TestItemValidClearWithKey(t *testing.T) { /* clear + key valid; clear + effect "big" invalid */ }
```
- [ ] **Step 2: Run** `go test ./internal/domain/reaction -v` — Expected: FAIL.
- [ ] **Step 3: Implement** in `Decide` / `Valid`; delete `MaxBatch`.
- [ ] **Step 4: Run** — Expected: PASS. **Step 5: Commit** `feat(reaction): clear one emoji; empty clear answers OK at the same rev`.

### Task 1.3: Apply per message, ACK with counts, rate limit after dedupe

**Files:**
- Modify: `backend/internal/contract/proto/frames.go` (new REACT / ACK payloads, delete `ReactBatchMax`, `ReactNothingToClear`), `proto/frame.go` (REACT_READ reserved, add `ReactSignal`, name table), `proto/messages.go` (v10; delete `ReactReadMsg`, `ReactReadItem`, `ReactReadAck*`, `ReadAckMsg.React`, `UpdateReact`, `UpdateReactRead`, `ReactReadInfo`)
- Modify: `backend/internal/core/application/reaction/service.go`, `ports.go`; delete `react_read_test.go`
- Modify: `backend/internal/core/adapters/postgres/frames_apply.go`, `frames.go` (delete `AppendReactReads`), `outbox.go`, `updates.go` (drop react kinds from getDifference)
- Modify: `backend/internal/core/adapters/http/chat/frames.go`, `handler.go` (drop `POST /react_read`), `reacts.go` contract mapping
- Modify: `backend/internal/cs/adapters/tcp/server.go` (`reactBatch`, drop `reactRead`)
- Test: `backend/internal/core/adapters/postgres/react_batch_test.go`, `backend/internal/cs/adapters/tcp/reactbatch_test.go`; delete `react_read_test.go` files (postgres, cs/tcp)

**Interfaces:**
- Produces (proto):
```go
type ReactOp struct {
	ClientReactID string `json:"client_react_id"`
	Msg    int64  `json:"msg"`
	Op     string `json:"op"`
	Emoji  string `json:"emoji,omitempty"`
	Effect string `json:"effect,omitempty"`
}
type ReactBatchMsg struct {
	Conv         int64     `json:"conv"`
	Ops          []ReactOp `json:"ops"`
	OverBudgetMs int64     `json:"over_budget_ms,omitempty"` // CS → core only (P3)
}
type ReactMsgState struct {
	Msg    int64          `json:"msg"`
	Rev    int64          `json:"rev"`
	Counts map[string]int `json:"counts"`
	Mine   []string       `json:"mine"`
}
type ReactRejected struct{ ClientReactID, Code string } // json: client_react_id, code
type ReactAckBatchMsg struct {
	Conv         int64           `json:"conv"`
	IDs          []string        `json:"ids"`
	Status       string          `json:"status"` // "OK" | "RATE_LIMITED" | "RETRY"
	RetryAfterMs int64           `json:"retry_after_ms,omitempty"`
	Msgs         []ReactMsgState `json:"msgs,omitempty"`
	Rejected     []ReactRejected `json:"rejected,omitempty"`
}
```
- Produces (app): `Service.ApplyBatch(ctx, a reaction.Actor, conv int64, items []reaction.Item, overBudget time.Duration) (BatchResult, error)` with `BatchResult{Status string; RetryAfter time.Duration; Msgs []MsgState; Rejected []Rejected; Signals []chat.ReactSignalItem}`; `FrameStore.ApplyMessage(ctx, a, conv, serverID int64, items []reaction.Item) (MsgOutcome, error)` (one tx: `FOR UPDATE` the message, decide items in order, write counts + react_ops rows on real changes, return rev/counts/mine/changed/last effect); `FrameStore.Priors(ctx, a, ids []string) (map[string]reaction.Prior, error)`; `FrameStore.MsgStates(ctx, user string, conv int64, ids []int64) ([]MsgState, error)`.

- [ ] **Step 1: Write failing tests** (postgres, against the test DB):
  - `TestApplyBatchAckCarriesCountsAndMine` — u1 adds 👍 twice and u2 adds ❤️ on m; u1's batch `[add ❤️]` → ACK `OK`, `msgs = [{msg: m, rev: 4, counts: {👍:2, ❤️:2}, mine: [👍, ❤️]}]`.
  - `TestApplyBatchOneResultPerMsg` — 3 ops over 2 msgs → `len(msgs) == 2`, `ids` in op order.
  - `TestApplyBatchEmptyClearNoRowNoSignal` — clear on a msg with none of mine → same rev, 0 react_ops rows, `Signals` empty.
  - `TestApplyBatchNoUserUpdatesNoOutbox` — after an add: 0 rows in `user_updates` and `outbox` for the msg.
  - `TestApplyBatchResendGetsCurrentState` — same batch twice → second ACK same rev, counts unchanged (P4).
  - `TestApplyBatchRejectedListed` — add of an unknown key → `rejected: [{id, "unknown_react"}]`, other ops applied.
  - `TestApplyBatchTwoDevicesSameUser` — M at rev 5: device A `add ❤️`, device B `clear` → rev 6, 7, final mine `[]`; reverse order → one ❤️ (diagram "2 devices, same user").
  - `TestApplyBatchOverBudget` — `overBudget = 1500ms`, new ids → `RATE_LIMITED`, `retry_after_ms = 1500`, nothing written.
  - `TestReactBatchOverBudgetReplayGetsAck` — (Review Focus) applied batch resent with `overBudget > 0` → `OK` with its state.
  - CS `reactbatch_test.go`: `TestReactBatchNoCap` (40 ops relayed), `TestReactBatchOverBucketForwardsOverBudget` (fake core sees `over_budget_ms > 0`), `TestReactReadIsReserved` (REACT_READ → bad_request).
- [ ] **Step 2: Run** `cd backend && go test ./internal/core/... ./internal/cs/... -run 'React' -v 2>&1 | tail -40` with `set -o pipefail` — Expected: FAIL (compile errors first).
- [ ] **Step 3: Implement.** Service order: valid → `Priors`; if `overBudget > 0` and not every id has a prior → `RATE_LIMITED`; group items by msg (first-appearance order) → `ApplyMessage` per msg (a tx failure on one msg → whole answer `RETRY`, already-committed msgs are safe to resend: dedupe); build `msgs` (`MsgStates` for msgs with only replayed ops); collect signals for changed msgs (`by` = actor user, `effect` = last applied add's effect). Delete the REACT_READ path, react update kinds in getDifference, react outbox rows and their sweeper branch.
- [ ] **Step 4: Run** — Expected: PASS. Run `go test ./... 2>&1 | tail -30` (pipefail) — Expected: PASS.
- [ ] **Step 5: Commit** `feat(reaction): REACT v10 — per-message apply, ACK with counts, no pts log`.

### Task 1.4: REACT_SIGNAL fan-out + CS throttle

**Files:**
- Modify: `backend/internal/contract/proto/envelope.go` (`Signal *ReactSignalMsg`, `Members int`), `proto/frames.go` (`ReactSignalMsg`)
- Modify: `backend/internal/core/application/delivery/scheduler.go` (`ScheduleReact` → `ScheduleReactSignal`), delivery fan-out file with `DeliverReact` → `DeliverReactSignal`
- Create: `backend/internal/cs/adapters/tcp/react_signal.go`
- Modify: `backend/internal/cs/adapters/tcp/server.go` (`deliver` handles `env.Signal`)
- Test: `backend/internal/cs/adapters/tcp/react_signal_test.go`, `backend/internal/core/application/delivery/react_signal_test.go`

**Interfaces:**
- Produces: `type ReactSignalItem struct{ Msg, Rev int64; By, Effect string }` (json `msg, rev, by, effect,omitempty`); `type ReactSignalMsg struct{ Type string "REACT_SIGNAL"; Conv int64; Msgs []ReactSignalItem }`; `Scheduler.ScheduleReactSignal(ctx, conv int64, members int, except reaction.Actor, items []chat.ReactSignalItem)` (best-effort, bulkhead, no outbox); `signalThrottle` in CS: `newSignalThrottle(window time.Duration, bigGroup int, now func() time.Time)`, `(*signalThrottle).offer(sess *session, sig ReactSignalMsg, members int)`.

- [ ] **Step 1: Write failing tests**
  - `TestSignalTargetsAllMemberDevicesButSender` — fan-out targets every device of every member except (actor user, actor device); the actor's other device is a target.
  - `TestSignalSmallChatEveryCommit` — members 5, 3 offers in 100 ms → 3 frames.
  - `TestSignalBigGroupThrottled` — members 21: offers at t=0 (m1 rev 15), t=100 (m1 rev 16 by u7, big), t=200 (m5 rev 4) → frame at t=0 `[m1/15]`, one frame at t=500 `[{m1,16,u7,big},{m5,4}]`.
  - `TestSignalNotStoredNotInDifference` — after a react, getDifference returns no react update.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.** Core: after `ApplyBatch` returns, `ScheduleReactSignal` with member count from the store. CS: per (conv, session) state `{lastSent time.Time; pending map[msg]ReactSignalItem; timer}`; ≤ 20 members bypass. Merge keeps the newest rev per msg and the last non-empty effect.
- [ ] **Step 4: Run** — Expected: PASS. **Step 5: Commit** `feat(reaction): REACT_SIGNAL push with big-group throttle`.

### Task 1.5: `POST /reacts/pull`

**Files:**
- Modify: `backend/internal/contract/proto/reacts.go` (pull types)
- Create: `backend/internal/core/application/reaction/pull.go`
- Create: `backend/internal/core/adapters/postgres/react_pull.go`
- Modify: `backend/internal/core/adapters/http/chat/reacts.go` (route), `handler.go`
- Test: `backend/internal/core/adapters/postgres/react_pull_test.go`, `backend/internal/core/adapters/http/chat/react_pull_test.go`

**Interfaces:**
- Produces (proto):
```go
type PullKnown struct{ Msg, Rev int64 }                    // json msg, rev
type PullChat struct {
	Conv   int64       `json:"conv"`
	Active bool        `json:"active,omitempty"`
	Since  *time.Time  `json:"since,omitempty"`
	Max    int         `json:"max,omitempty"`
	Msgs   []PullKnown `json:"msgs"`
}
type ReactPullRequest struct {
	Queue string     `json:"queue,omitempty"` // priority | background | scheduled
	Mode  string     `json:"mode,omitempty"`  // snapshot
	Chats []PullChat `json:"chats"`
}
type WhoEntry struct{ User, Emoji string; ReactedAt time.Time } // json user, emoji, reacted_at
type PulledMsg struct {
	Msg    int64          `json:"msg"`
	Rev    int64          `json:"rev"`
	Counts map[string]int `json:"counts"`
	Mine   []string       `json:"mine"`
	Who    []WhoEntry     `json:"who,omitempty"`
}
type LatestOnMine struct{ Msg int64; User, Emoji string; ReactedAt time.Time }
type PulledChat struct {
	Conv         int64         `json:"conv"`
	Status       string        `json:"status,omitempty"` // LOG_EXPIRED | FORBIDDEN
	Msgs         []PulledMsg   `json:"msgs,omitempty"`
	LatestOnMine *LatestOnMine `json:"latest_on_mine,omitempty"`
}
type ReactPullResponse struct {
	Status   string       `json:"status"` // OK
	SyncedAt time.Time    `json:"synced_at"`
	Chats    []PulledChat `json:"chats"`
}
const ReactLogRetention = 7 * 24 * time.Hour
const PullMaxChats, PullMaxSnapshotChats, PullMaxMsgs, SnapshotMax = 20, 2, 200, 200
```
- Produces (app): `Service.Pull(ctx, a reaction.Actor, req proto.ReactPullRequest) (proto.ReactPullResponse, error)`; `FrameStore.Pull(ctx, user string, now time.Time, req) ([]proto.PulledChat, error)`.

- [ ] **Step 1: Write failing tests** (postgres):
  - `TestPullOnlyNewerRevs` — known `{m1:14, m5:4}`, server m1 at 16, m5 at 4 → only m1.
  - `TestPullRevZeroMeansNothingLocal` — known `{m5:0}`, m5 at 4 → m5 returned.
  - `TestPullWhoOnlyOnMyMsgs` — `who` present on caller's message, absent on others'.
  - `TestPullDeltaSinceAddsChangedMsgs` — since = t0, m3 changed after t0 not in `msgs` → m3 returned.
  - `TestPullSinceOlderThan7dIsLogExpired` — `{conv, status: "LOG_EXPIRED"}`, no msgs for that chat, other chats fine.
  - `TestPullSnapshotNewest200WithReactionsOnly` — 250 msgs, 30 with reactions in the newest 200 → exactly those 30, no rev filter.
  - `TestPullOmitsRecalled` (C6), `TestPullNotMemberForbidden` (P8), `TestPullLatestOnMineIsNewestByOthers`, `TestPullSyncedAtIsServerTime`.
  - HTTP: `TestPullLimits` — 21 chats → 400; snapshot with 3 chats → 400; `max` 201 → 400.
- [ ] **Step 2: Run** — Expected: FAIL. **Step 3: Implement** (one read-only tx, `synced_at = now()` read first). **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(reaction): POST /reacts/pull (dirty, priority, background, delta, snapshot)`.

### Task 1.6: React log retention job + PR

**Files:**
- Create: `backend/internal/core/adapters/postgres/react_log_prune.go`; wire the ticker in `backend/cmd/chat/` core start (next to the outbox sweeper)
- Test: `backend/internal/core/adapters/postgres/react_log_prune_test.go`

**Interfaces:**
- Produces: `func (f *Frames) PruneReactLog(ctx context.Context, before time.Time, limit int) (int64, error)`; job every 1 h, `before = now - ReactLogRetention`, batches of 5 000 until < limit.

- [ ] **Step 1: Test** `TestPruneReactLogDeletesOlderThan7d` (rows at now-8d deleted, now-6d kept). **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS.
- [ ] **Step 5: Full backend check** `cd backend && set -o pipefail && go vet ./... && go test ./... 2>&1 | tail -30` — Expected: PASS.
- [ ] **Step 6: Commit** `feat(reaction): prune react_ops after 7 days`, then follow the stacked-PR rules (CLAUDE.md): `gh pr list --head react-pull/1-server`, push, `gh pr create --draft --base main`. Body lists the DB change request link and "do not merge before DB approval".

---

## Part 2 — PR `react-pull/2-sender` (base: `react-pull/1-server`)

### Task 2.1: Wire types, pending shape, merge

**Files:**
- Modify: `frontend/src/chat/adapters/server/protocol.ts` (v10; REACT / ACK / SIGNAL zod schemas; drop REACT_READ, react update kinds), `frame.ts` (`ReactSignal: 33`, `ReactRead` removed)
- Modify: `frontend/src/shared/limits.ts` (delete `REACT_BATCH_MAX`, `REACT_READ_*`, `REACT_NOTIFY_MS`; add `REACT_ACK_TIMEOUT_MS = 5_000`, `REACT_BACKOFF_MAX_MS = 30_000`, `REACT_PULL_DEBOUNCE_MS = 300`)
- Modify: `frontend/src/shared/domain/chat-domain.ts` (`ReactOpWire`, `ReactAck`, `ReactSignal`, `ReactMsgState`)
- Modify: `frontend/src/renderer/features/chat/application/pending-reacts.ts`
- Create: `frontend/src/renderer/features/chat/application/react-merge-ops.ts`
- Test: `frontend/tests/unit/renderer/pending-reacts.test.ts`, `frontend/tests/unit/renderer/react-merge-ops.test.ts`

**Interfaces:**
- Produces:
```ts
export interface ReactOpWire { client_react_id: string; msg: number; op: 'add' | 'clear'; emoji?: string; effect?: 'big' }
export interface ReactMsgState { msg: number; rev: number; counts: Record<string, number>; mine: string[] }
export type ReactAck =
  | { conv: number; ids: string[]; status: 'OK'; msgs: ReactMsgState[]; rejected?: { client_react_id: string; code: string }[] }
  | { conv: number; ids: string[]; status: 'RATE_LIMITED'; retry_after_ms: number }
  | { conv: number; ids: string[]; status: 'RETRY' };
export interface ReactSignal { type: 'REACT_SIGNAL'; conv: number; msgs: { msg: number; rev: number; by: string; effect?: 'big' }[] }
// pending-reacts.ts (P7):
export interface PendingOp { clientReactId: string; conv: number; serverId: number | null; clientMsgId?: string; op: 'add' | 'clear'; emoji?: string; effect?: 'big'; at: number; seq: number }
// react-merge-ops.ts:
export function mergePending(ops: readonly PendingOp[], mine: (conv: number, serverId: number) => ReadonlySet<string>): { kept: PendingOp[]; dropped: PendingOp[] }
```
- [ ] **Step 1: Write failing tests** (`react-merge-ops.test.ts`), one per merge-note line, `mine` = local DB + ACKed + in flight:
```ts
it('+❤️ then clear ❤️ drops the add', () => expect(ids(mergePending([add('a','❤️'), clr('b','❤️')], none).kept)).toEqual(['b']));
it('clear all drops all earlier unsent ops of that msg', ...);       // [add a 👍, add b ❤️, clear c] → kept [c]
it('clear with nothing to remove is dropped', ...);                  // mine empty, no earlier add → kept []
it('clear then + sends both in order', ...);                         // [clear a ❤️, add b ❤️] with mine {❤️} → [a, b]
it('ops on a msg with no server_id wait', ...);                      // serverId null → neither kept nor dropped
it('other msgs are untouched', ...);
```
  `pending-reacts.test.ts`: `keeps tap order and effect across reload`, `pending works in memory when storage throws` (Review Focus), `drops ops older than 1 day`.
- [ ] **Step 2: Run** `cd frontend && pnpm vitest run tests/unit/renderer/react-merge-ops.test.ts tests/unit/renderer/pending-reacts.test.ts` — FAIL.
- [ ] **Step 3: Implement.** **Step 4:** PASS. **Step 5: Commit** `feat(reacts): v10 wire types, pending shape, merge before flush`.

### Task 2.2: Sender lane (A0–A10)

**Files:**
- Modify (rewrite): `frontend/src/renderer/features/chat/application/react-lane.ts`
- Modify: `frontend/src/renderer/features/chat/application/page-reacts.ts` (overlay + ACK apply), `frontend/src/chat/application/chat-engine.ts` (`react` relays `ReactOpWire[]`; `reactAck` carries `ReactAck`; drop `reactRead`, `reactReadAck`), web + desktop chat access adapters
- Modify: `frontend/src/chat/application/react-apply.ts` (ACK → `applyReactState`, see Task 3.1 interface; this task uses a fake store)
- Test: `frontend/tests/unit/renderer/react-lane.test.ts`, `frontend/tests/unit/renderer/page-reacts.test.ts`

**Interfaces:**
- Consumes: `mergePending`, `PendingOp`, `ReactAck` (Task 2.1).
- Produces:
```ts
export type LaneState = 'A0'|'A1'|'A2'|'A3'|'A4'|'A5'|'A6'|'A7'|'A8'|'A9'|'A10';
export interface ReactLaneDeps {
  pending: PendingReacts; now(): number; random(): number; setTimer(fn: () => void, ms: number): () => void;
  transmit(conv: number, ops: ReactOpWire[]): boolean;
  mine(conv: number, serverId: number): ReadonlySet<string>;
  applyAck(conv: number, msgs: ReactMsgState[]): Promise<{ msg: number; applied: boolean }[]>; // rev rule in the store
  pull(): Promise<void>;                                     // priority pull (Part 4 wires the real one)
  overlayChanged(conv: number): void;
}
export interface ReactLane {
  tap(input: { conv: number; serverId: number | null; clientMsgId?: string; op: 'add' | 'clear'; emoji?: string; effect?: 'big' }): string;
  messageAcked(clientMsgId: string, serverId: number): void;
  onAck(ack: ReactAck): Promise<void>;
  onDisconnect(): void; onReconnect(): Promise<void>; onAppStart(): Promise<void>;
  overlay(conv: number, serverId: number): OverlayEntry[];
  state(clientReactId: string): LaneState;
}
```
- [ ] **Step 1: Write failing tests** (fake timers), mapping the pseudo-code:
  - `flush sends all merged ops of a chat in one batch, no cap` (30 taps → one `transmit` with 30 ops).
  - `one batch in flight per chat` (second flush while in flight → no transmit).
  - `no ACK in 5 s resends the same body` (deep-equal first and second `transmit` args).
  - `backoff 1, 2, 4 … capped at 30 s with jitter` (`random` fixed → exact waits 1000, 2000, 4000 … 30000 ±20 %).
  - `RATE_LIMITED waits retry_after_ms then resends the same batch, never re-merged` (a tap during the wait is not in the resend).
  - `ACK with other ids is ignored`.
  - `ACK OK removes ops from pending and keeps overlay until reaction_rev ≥ ack rev`.
  - `late ACK after a newer pull is skipped` (applyAck returns `applied: false` → overlay still cleared, pending removed).
  - `rejected op clears overlay and never resends` (Review Focus).
  - `onDisconnect keeps inFlight and pending and stops timers`; `onReconnect pulls, then resends inFlight, then flushes` (call order).
  - `onAppStart loads pending, pulls, resends, flushes`.
  - `give up after 1 day drops op and clears overlay`.
  - `op waits while message has no server_id, goes after messageAcked`.
- [ ] **Step 2: Run** `pnpm vitest run tests/unit/renderer/react-lane.test.ts tests/unit/renderer/page-reacts.test.ts` — FAIL.
- [ ] **Step 3: Implement** the diagram pseudo-code (spec §5 block) with `inFlight = kept` (D1).
- [ ] **Step 4: Run** — PASS; `pnpm typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(reacts): sender lane A0–A10 with ACK counts`. Open draft PR on `react-pull/1-server` (stacked-PR rules).

---

## Part 3 — PR `react-pull/3-receiver` (base: `react-pull/2-sender`)

### Task 3.1: Client schema + `applyReactState` in both stores

**Files:**
- Modify: `frontend/src/db/adapters/sqlite/schema.ts` (v12), `sqlite/reactions.ts`, `sqlite/queries.ts`, `sqlite/database.ts`
- Modify: `frontend/src/chat/adapters/storage/indexeddb-schema.ts` (v10), `indexeddb-store.ts`, `dal-store.ts`, `frontend/src/shared/ipc/dal.ts`
- Modify: `frontend/src/chat/application/reaction-cache.ts`
- Test: `frontend/tests/contract/chat-persistence/reaction-storage.test.ts` (runs against both stores)

**Interfaces:**
- Produces: schema — `messages`: drop `reaction_seen_rev`, `reaction_other_rev`, `reacts_base_rev`; add `react_stale INTEGER NOT NULL DEFAULT 0`; `message_reacts` (P5): `(conv_id, server_id, user_id, react_key, count, reacted_at REAL NULL)` + index `(conv_id, reacted_at)`; `conv_state`: drop `react_unread`, add `last_react_sync_at REAL NULL` + index. IndexedDB mirrors with the camelCase names (`reactStale`, `reactedAt`, `lastReactSyncAt`).
```ts
export interface PulledMsg { msg: number; rev: number; counts: Record<string, number>; mine: string[]; who?: { user: string; emoji: string; reacted_at: string }[] }
export interface AppliedReact { conv: number; serverId: number; rev: number; added: string[] } // emojis whose count went up
// ReactionCache:
applyReactState(conv: number, msgs: PulledMsg[], opts?: { syncedAt?: number; snapshot?: boolean; latestOnMine?: LatestOnMine }): Promise<AppliedReact[]>;
markReactStale(conv: number, items: { serverId: number; badge: boolean }[]): Promise<void>; // badge → 2, else max(1, current)
staleReacts(conv: number): Promise<{ serverId: number; rev: number }[]>;
reactBadge(conv: number): Promise<number>;
dueReactChats(now: number, limit: number): Promise<{ conv: number; lastReactSyncAt: number | null }[]>;
knownRevs(conv: number, serverIds: number[]): Promise<{ msg: number; rev: number }[]>;
```
- [ ] **Step 1: Write failing contract tests** (both stores):
  - `applyReactState replaces counts and mine when rev is newer`; `skips when rev ≤ local`.
  - `applyReactState skips unknown messages` (Review Focus) — other msgs of the call still apply.
  - `who rows only on my messages, snapshot replaces the who list`.
  - `sets last_react_sync_at in the same tx` — a thrown write leaves both unchanged.
  - `returns added emojis` (👍 2→3 → `['👍']`; clear → `[]`).
  - `markReactStale badge only counts my msgs with by ≠ me`; `applyReactState clears react_stale`.
  - `dueReactChats: null first, then oldest, > 24 h only`.
- [ ] **Step 2: Run** `pnpm vitest run tests/contract/chat-persistence/reaction-storage.test.ts` — FAIL.
- [ ] **Step 3: Implement** both stores; bump versions (wipe on open, existing pattern).
- [ ] **Step 4: Run** — PASS. **Step 5: Commit** `feat(reacts): client schema v12/v10 and applyReactState`.

### Task 3.2: Pull API + dirty set + receiver (R0–R6)

**Files:**
- Create: `frontend/src/chat/adapters/server/react-pull-api.ts`
- Create: `frontend/src/chat/application/react-pull.ts`
- Modify: `frontend/src/chat/application/engine.ts` / `chat-engine.ts` (route REACT_SIGNAL; new Page→engine message `reactView`; engine→Page event `reactsApplied`)
- Modify: `frontend/src/renderer/features/chat/application/page-reacts.ts` (animate rule, send `reactView`)
- Delete: `frontend/src/chat/application/react-read-queue.ts`, `react-receiver.ts`, their tests; remove `applyReactRead` / `diffReactions` from `chat-domain.ts`
- Test: `frontend/tests/unit/chat/react-pull.test.ts`, `frontend/tests/unit/chat/react-pull-api.test.ts`, `frontend/tests/unit/renderer/page-reacts.test.ts`

**Interfaces:**
- Consumes: `applyReactState`, `markReactStale`, `staleReacts`, `knownRevs` (Task 3.1).
- Produces:
```ts
// react-pull-api.ts
export interface PullChatReq { conv: number; active?: boolean; since?: string; max?: number; msgs: { msg: number; rev: number }[] }
export interface PullReq { queue?: 'priority' | 'background' | 'scheduled'; mode?: 'snapshot'; chats: PullChatReq[] }
export interface PullRes { status: 'OK'; synced_at: string; chats: ({ conv: number; msgs: PulledMsg[]; latest_on_mine?: LatestOnMine } | { conv: number; status: 'LOG_EXPIRED' | 'FORBIDDEN' })[] }
export function createReactPullClient(opts: ReactsClientOptions): { pull(req: PullReq): Promise<PullRes> };
// react-pull.ts
export interface ReactView { active: number | null; open: number[]; visible: Record<number, number[]> }
export interface ReactPuller {
  signal(s: ReactSignal, me: string): void;          // R0 → dirty set or R1 stale
  view(v: ReactView): void;                           // open chat / scroll → visible-range pull (stale included)
  pullPriority(): Promise<void>;                      // reconnect / app start (Part 4)
}
export function createReactPuller(deps: { api; store: ReactionCache; setTimer; me(): string; applied(a: AppliedReact[], effects: Map<string, 'big'>): void }): ReactPuller;
```
- [ ] **Step 1: Write failing tests** (`react-pull.test.ts`, fake timers):
  - `signals for a chat on screen go in one pull, at once` (3 SIGNALs in one tick, m901 twice → one call with `{m901, m905}` and known revs; superseded the 300 ms debounce on 2 Dec).
  - `one pull in flight per chat; signals during it give exactly one more pull after`.
  - `signal for a chat not open marks react_stale, no pull`; `badge only when by ≠ me on my msg`.
  - `closing a chat mid-pull marks later signals stale` (Review Focus).
  - `open chat pulls visible range plus stale msgs`; `scroll pulls the new visible range`.
  - `big effect from SIGNAL is kept with the dirty id and passed to applied` (D4).
  - `react-pull-api.test.ts`: request body shape for each variant; `LOG_EXPIRED` parsed.
  - `page-reacts.test.ts`: `animates only when emojis were added and rev > reactionPlayedRev`; `a jump 5 → 7 plays once`; `clear never animates` (R6); `big when the SIGNAL said big`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS; `pnpm typecheck && pnpm lint` — PASS.
- [ ] **Step 5: Commit** `feat(reacts): SIGNAL dirty set, debounced pull, receiver R0–R6`. Open draft PR on `react-pull/2-sender`.

---

## Part 4 — PR `react-pull/4-reconnect` (base: `react-pull/3-receiver`)

### Task 4.1: Priority / background queues and start order

**Files:**
- Create: `frontend/src/chat/application/react-queues.ts`
- Modify: `frontend/src/chat/application/react-pull.ts` (submit through the queues), `frontend/src/renderer/features/chat/application/react-lane.ts` (`pull` dep → `pullPriority`), engine reconnect hook
- Test: `frontend/tests/unit/chat/react-queues.test.ts`, extend `react-lane.test.ts`

**Interfaces:**
- Produces:
```ts
export interface ReactQueues {
  priority(job: () => Promise<void>): Promise<void>;   // runs first; blocks resend
  background(job: () => Promise<void>): void;          // ≤ 20 chats per call, throttled, pauses while priority has work
  promote(conv: number): void;                          // opened chat jumps to priority
  idle(): Promise<void>;
}
export const REACT_BACKGROUND_GAP_MS = 1_000;
```
- [ ] **Step 1: Write failing tests**
  - `reconnect: priority pull (active chat first, then open chats; visible range + known revs) before resend` — call order `pull(priority)` → `transmit` → `flush`.
  - `priority body puts the active chat first with active: true`.
  - `background waits while priority has work`; `background batches ≤ 20 chats per call with since = last_react_sync_at`.
  - `a chat opened while queued in background moves to priority`.
  - `ACK lost + socket dropped: reconnect pull clears the overlay; the resend is deduped` (fake server returns the same rev).
- [ ] **Step 2–4:** FAIL → implement → PASS (`pnpm vitest run tests/unit/chat/react-queues.test.ts tests/unit/renderer/react-lane.test.ts`).
- [ ] **Step 5: Commit** `feat(reacts): priority/background pull queues, pull before resend`. Open draft PR on `react-pull/3-receiver`.

---

## Part 5 — PR `react-pull/5-scheduled` (base: `react-pull/4-reconnect`)

### Task 5.1: §6 scheduled sync

**Files:**
- Create: `frontend/src/chat/application/react-sync-schedule.ts`
- Modify: engine start-up wiring (`frontend/src/chat/session-wiring.ts`)
- Test: `frontend/tests/unit/chat/react-sync-schedule.test.ts`

**Interfaces:**
- Consumes: `dueReactChats`, `applyReactState` (`syncedAt`, `snapshot`), `ReactQueues.background`, pull client.
- Produces:
```ts
export const REACT_SYNC_FIRST_MS = 30_000, REACT_SYNC_EVERY_MS = 600_000, REACT_SYNC_TARGET_MS = 86_400_000,
  REACT_SYNC_HARD_MS = 172_800_000, REACT_LOG_MS = 604_800_000, REACT_SYNC_CALLS = 3, REACT_SYNC_CHATS = 20, REACT_SNAPSHOT_CHATS = 2, REACT_SNAPSHOT_MAX = 200;
export function createReactSyncSchedule(deps: { store; queues: ReactQueues; api; now(); setTimer; canRun(): boolean }): { start(): void; stop(): void; runOnce(): Promise<void> };
```
`canRun()` is false when the app is in the background, on low power, on a metered link, or while priority has work.
- [ ] **Step 1: Write failing tests**
  - `first run 30 s after start, then every 10 min`.
  - `picks chats > 24 h, null first, oldest first, 20 per call, ≤ 3 calls`.
  - `last sync ≤ 7 d → delta with since; > 7 d or null → snapshot, ≤ 2 chats, max 200`.
  - `LOG_EXPIRED keeps last_react_sync_at and snapshots that chat`.
  - `apply sets last_react_sync_at = synced_at (server time, not the client clock)`.
  - `skips when canRun() is false`; `chats past the 2 d hard limit go first`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(reacts): scheduled reaction sync (delta / snapshot)`. Open draft PR on `react-pull/4-reconnect`.

---

## Part 6 — PR `react-pull/6-ui` (base: `react-pull/5-scheduled`)

### Task 6.1: Input machine I0–I7, chat list, remove reaction read UI

**Files:**
- Modify: the message reaction bar / chip components under `frontend/src/renderer/features/chat/presentation/components/` (find the ones `desktop-reactions.test.tsx` renders), `ConversationRail.tsx` (chat list line + badge from `reactBadge`)
- Delete: `MarkReactionsRead.tsx`, `react-attention.ts`, `useReactAttention.ts`, their tests and wiring
- Test: `frontend/tests/component/desktop-reactions.test.tsx`, `frontend/tests/component/conversation-rail.test.tsx`

**Interfaces:**
- Consumes: `ReactLane.tap` (Task 2.2), `reactBadge` and `latest_on_mine` rows (Task 3.1).

- [ ] **Step 1: Write failing tests**
  - `hover shows the reaction bar and never sends` (I1); `hover on an emoji plays its preview once` (I2); `hover on a chip shows who reacted, 99+ cap` (I3).
  - `release before 400 ms = tap: small animation, one add` (I5); `held 400 ms = long press: big animation, one add with effect big` (I6).
  - `move off, scroll or Esc cancels: nothing sent` (I7); `click on an existing chip = +1`.
  - Rail: `shows the newer of last message time and newest reacted_at on my msgs`; `a reaction does not move the chat up`; `badge counts my msgs changed while closed and clears on open`.
- [ ] **Step 2–4:** FAIL → implement → PASS (`pnpm vitest run tests/component/desktop-reactions.test.tsx tests/component/conversation-rail.test.tsx`).
- [ ] **Step 5: Commit** `feat(reacts): input machine, chat list reaction line, drop reaction read UI`.

### Task 6.2: End-to-end check + PR

- [ ] **Step 1: Clean build and run the reaction e2e**: `cd frontend && rm -rf .vite out .run && set -o pipefail && pnpm e2e:reaction 2>&1 | tail -40`. Backend from the main checkout's `backend/.env` (source it; never print it). Expected: all pass except the known baseline `reaction/*` failures — list any new failure with its output.
- [ ] **Step 2: Live two-device check** (desktop + browser, same user + another member): tap on device 1 → device 2 updates within ~1 s; long press plays big on the live device; device 3 offline during the taps → after reconnect the visible messages show the new counts before any resend.
- [ ] **Step 3: Full suites** `pnpm typecheck && pnpm lint && pnpm test` and `cd ../backend && go test ./...` (pipefail) — PASS.
- [ ] **Step 4:** Open draft PR on `react-pull/5-scheduled`; report all six PR numbers read from `gh pr create` output.
