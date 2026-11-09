# Backend unit layout: implementation plan

> **For agentic workers:** execute one task at a time, in order. Steps use checkbox (`- [ ]`) syntax. No task is done until its gate output is pasted into the PR body (evidence before claims).
> - **GPT / Codex agents (current executor: GPT Sol 6):** follow [`handoffs/2026-11-06-units-layout-GPT-PROMPT.md`](../handoffs/2026-11-06-units-layout-GPT-PROMPT.md); it replaces the Claude-only `superpowers:*` skills with a plain protocol.
> - **Claude agents:** may use superpowers:executing-plans / subagent-driven-development and verification-before-completion instead.

**Goal:** Move every Go backend package into the frontend-style layout: runtime unit (`core`, `cs`, `client`, `tools`), then layer (`application`, `adapters`), with consumer-owned `ports.go` and shared `domain`, `contract` and `platform`. Behaviour must not change.

**Architecture:** This is a strangler migration. Each task moves one capability into its new home and keeps a thin legacy bridge until every consumer has moved. An import-graph test enforces the dependency matrix, and `legacy.json` lists the allowed exceptions; the list can only shrink.

**Tech Stack:** Go 1.26.10 (existing module `github.com/huydang/backend`), pgx/v5, go-redis/v9, etcd JSON gateway, Docker Compose services. No new dependencies.

**Spec:** [`backend/docs/superpowers/specs/2026-11-06-backend-units-layout-design.md`](../specs/2026-11-06-backend-units-layout-design.md). It amends [`2026-11-04-backend-clean-architecture-design.md`](../specs/2026-11-04-backend-clean-architecture-design.md), whose invariants still apply. Read both before Task R0.

## Global Constraints

- One module, one binary (`bin/chat`), the same roles, flags, defaults, routes, frames, error codes, metrics names, schema (`migrations/001_init.sql` only) and client file formats.
- No new entries in `go.mod`.
- Dependency matrix: as in the spec section "Dependency rules". The R0 test enforces it, and later tasks never add a `legacy.json` row.
- Domain values are imported without an alias. Application packages are imported with the aliases `appchat`, `appconv`, `appdelivery`, `appmedia`, `appidentity`, `appaudit`, `appsession` and `appclient`. HTTP adapters are imported as `httpchat`, `httpmedia`, `httpkeys` and `httpops`.
- Ports live in `ports.go` inside the consuming application package. Never create a central ports package.
- When code moves, its teaching comments move with it, word for word. Do not reword them.
- **Tests keep their names when they move.** The only exception is a test deleted on purpose; it must be removed from `test-names.baseline` in the same commit, with the reason in the commit body.
- 16 partitions, chosen by `conv_id % 16`. Append is one transaction, in the order duplicate lookup, device order, recall lock, epoch fence, insert, recall blank plus audit, outbox, notify, commit. No `pgx.Tx`, `redis.Pipeliner` or `*http.Request` may appear in any port.
- ACK only after commit. The outbox row is deleted only after delivery succeeds. Shutdown drains before the leases are released.
- Use test databases only: `CHAT_TEST_DB=chat_ca_verify` and `CHAT_TEST_REDIS_DB=12`. Never touch database `chat` or Redis DB 0. Run packages serially with `-p 1`.
- macOS `sed` needs `sed -i ''`. All Go and Docker commands run on the Mac, from `backend/`.
- No push, merge or deploy unless the user asks. Each task is one branch stacked on the previous one: `refactor/backend-units-R<id>`.
- Before deleting any legacy package, search all production and test Go files for its imports and migrate every remaining consumer in that same task. Build and run the affected tests; preserve test names and assertions. Do not defer a consumer to a later task.

### Environment (export before every gate)

```bash
docker compose --profile replica --profile etcd up -d --wait postgres postgres-replica etcd redis
export CHAT_PG=postgres://chat:chat@localhost:55432/chat CHAT_REDIS=localhost:56379 \
       CHAT_PG_REPLICA=postgres://chat:chat@localhost:55433/chat CHAT_ETCD=http://127.0.0.1:52379 \
       CHAT_TEST_DB=chat_ca_verify CHAT_TEST_REDIS_DB=12
```

### Task gate `G` and full gate `F` (the script is created in R0)

- `scripts/ca-gate.sh <label> <pkg>...` (gate `G`) fails if any of the following is true:
  - a required env var is unset
  - `gofmt -l cmd internal` prints anything
  - `go vet ./...` fails
  - `go build -o bin/chat ./cmd/chat` fails
  - `go test -p 1 -race -count=1 ./internal/architecture` fails
  - `go test -p 1 -race -count=1 -json <pkg>...` exits non-zero or reports any `"Action":"fail"` event
  - any skip event carries a `"Test"` field

  It writes `.run/ca/<label>.json` and prints `GATE <label> OK pass=<n>`.
- `scripts/ca-gate.sh --full <label>` (gate `F`) does the same over `./...`. In addition, it compares the sorted multiset of passed test names with `docs/qa/fixtures/clean-architecture/test-names.baseline`, using `comm -23 baseline current`. Any line printed means a test went missing, and the gate fails.

Every task ends with `G`. Tasks R2, R5, R6b, R8 and R11 also end with `F`, and are **milestones**: stop after the milestone, write the milestone handoff (see the GPT prompt), and wait for an independent review (human or Claude) before the next task.

### Legacy allowance codes

| Code | Task | Code | Task | Code | Task |
| --- | --- | --- | --- | --- | --- |
| 100 | R0 | 105 | R3c | 110 | R6b |
| 101 | R1 | 106 | R3d | 111 | R7 |
| 102 | R2 | 107 | R4 | 112 | R8 |
| 103 | R3a | 108 | R5 | 113 | R9a |
| 104 | R3b | 109 | R6a | 114 | R9b |
| | | | | 115 | R10 |
| | | | | 116 | R11 |

**Definition of done for every task**, on top of its gate: `grep -c '"task": <own code>' internal/architecture/legacy.json` prints `0`, and the ceiling file has the same rows as `legacy.json`.

## Review Focus

1. **A commit succeeds but the reply is lost, or the request context is cancelled right after commit.** The retry must return the same server ID and sequence, and delivery must still happen. This is pinned by `TestCancelledRequestStillDelivers` (R3a, new), `TestScheduleDetachesFromCaller` (R5, new) and the existing `TestDuplicateSendStillStartsFanout`.
2. **The owner changes while a forwarded SEND is in flight.** There must be no second hop and no stale commit, and the sequencer cache must reload. This is pinned by `TestForwardedRequestNeverForwardsAgain` (R3a) and the existing `TestAppendFencesOldEpoch` and `TestHandoverUnderLoad`.
3. **A rollback must not leave partial rows.** If the outbox insert fails inside Append (including a recall), there must be no message, no blanked original, no audit row, no outbox row, and no gap in the next sequence. This is pinned by `TestAppendRollbackLeavesNoPartialRows` (R2).
4. **Mapping must preserve legacy values.** Mapping between wire, domain and storage must preserve a nil versus empty attachment, `Sealed` nil versus empty, millisecond `TS`, the empty `Kind` of normal messages, `ERROR.ref` and `Expect`. This is pinned by the existing `TestContractRoundTripPreservesLegacyFields` and `TestMessageMappingRoundTrip`, which R3a adds.
5. **Old client files must still load and be written back unchanged.** The client state and key files on disk from before the migration must load, retry with the same ciphertext and `client_msg_id`, and be written back byte-compatible. This is pinned by `TestClientStateFileRoundTrip` (R9a) against the fixtures in `docs/qa/fixtures/clean-architecture/`.

---

### Task R0: Realign the import guardrails and prune the scaffolding (code 100)

**Files:**
- Create: `scripts/ca-gate.sh` (behaviour defined above), and `docs/qa/fixtures/clean-architecture/test-names.baseline`.
- Modify: `internal/architecture/dependencies_test.go`, `internal/architecture/legacy.json`, `internal/architecture/testdata/legacy-ceiling.json`.
- Delete fixtures: `internal/architecture/testdata/{application-proto,server-crypto}` (old paths). Keep `testdata/domain-postgres`.
- Create fixtures under `internal/architecture/testdata/<name>/`. Each one is a single `bad.go` containing a single import:

| Fixture | File path inside the fixture | Forbidden import |
| --- | --- | --- |
| `application-contract` | `internal/core/application/chat/bad.go` | `.../internal/contract/proto` |
| `application-sibling` | `internal/core/application/chat/bad.go` | `.../internal/core/application/media` |
| `application-sdk` | `internal/core/application/chat/bad.go` | `github.com/jackc/pgx/v5` |
| `unit-cross` | `internal/cs/adapters/tcp/bad.go` | `.../internal/core/application/chat` |
| `client-to-core` | `internal/client/application/bad.go` | `.../internal/core/adapters/postgres` |
| `tools-to-core` | `internal/tools/load/bad.go` | `.../internal/core/application/chat` |
| `platform-redis` | `internal/platform/httpx/bad.go` | `github.com/redis/go-redis/v9` |
| `server-crypto` | `internal/core/adapters/http/chat/bad.go` | `.../internal/client/adapters/e2ee` |
| `allowed` (positive) | several files, one per allowed edge in the matrix | see Step 2 |

- Move `internal/adapter/http/chat/{mapping.go,mapping_test.go}` to `internal/core/adapters/http/chat/` (package `chat`, unchanged).
- Delete `internal/domain/{audit,delivery,media}/`, `internal/domain/identity/keys.go`, `internal/domain/conversation/conversation.go`, and all records in `internal/domain/identity/identity.go` except `Caller`.
- In `internal/domain/chat/message.go`, remove the `var _ = conversation.Partitions` line and the import it uses. Also remove the unused `Receipt` type; R3b adds `ReceiptState`, which has real callers.

**Interfaces:**
- Produces (test-internal, used by later tasks only through the test): `type place struct{ Unit, Layer string }`, `func classify(pkg string) place`, `func permitted(pkg, imp string) bool`, and `func serverCryptoViolations(g importGraph) []string`. `classify` returns:
  - `{"", "domain" | "contract" | "platform" | "cmd" | "testenv" | "migrations" | "tools"}`
  - `{"core" | "cs" | "client", "application" | "adapters"}`
  - `{"", "legacy"}` for everything else.
  - `internal/cs` itself and `internal/cs/*.go` count as legacy. Only `internal/cs/application/...` and `internal/cs/adapters/...` count as unit `cs`.

- [x] **Step 1: Record the baseline before changing anything.** Export the env and run `go test -p 1 -race -count=1 -json ./... > .run/ca/baseline.json`. You may need to `mkdir -p .run/ca` first, and add `/.run/` to `.gitignore` if it isn't already ignored. Required result: exit 0, zero fail events, and **zero skip events with a Test field**. If there are skips, fix the environment rather than the code, and do not continue until they are gone. Then write the baseline: `grep '"Action":"pass"' .run/ca/baseline.json | grep -o '"Test":"[^"]*"' | sort > docs/qa/fixtures/clean-architecture/test-names.baseline`. Record the counts in the PR body.
- [x] **Step 2: Write the fixtures** from the table. The `allowed` fixture contains one file per row of the spec matrix, each importing one permitted target, for example `internal/core/adapters/postgres/ok.go` importing `github.com/jackc/pgx/v5` and `internal/core/application/chat/ports_ok.go` importing `.../internal/domain/chat`. Add `TestDependencyCheckerAcceptsAllowedFixture`, which asserts `violations(readGraph("testdata/allowed"), nil)` is empty. Extend the rejection loop in `TestDependencyCheckerRejectsForbiddenFixtures` to all nine forbidden fixtures.
- [x] **Step 3: Run the tests and confirm they fail.** `go test -count=1 ./internal/architecture -run 'Fixture'`. Expected: FAIL. At least `unit-cross`, `application-sibling`, `tools-to-core` and `allowed` must be reported, because the old matrix doesn't know these paths.
- [x] **Step 4: Rewrite `permitted` on top of `classify`**, implementing the spec matrix exactly:
  - The application allowlist is stdlib plus `internal/domain/...`, `internal/platform/breaker`, `internal/platform/ring`, `github.com/google/uuid` and `golang.org/x/sync/singleflight`.
  - An adapter may import its own unit's `application` and `adapters`, plus `domain`, `contract`, `platform`, any non-local import, and `migrations` (unit `core` only).
  - Legacy packages may import anything under the new roots (`legacyBridge`).
  - `testenv` must not be imported by production code.
  - In `serverCryptoViolations`, the roots become the legacy server packages (`router`, `store`, `sequencer`, `fanout`, `relay`, `media`, `keys`, `members`, `inbox`, `registry`, `cs` root) plus `internal/core` and `internal/cs/application|adapters`. The targets become `internal/e2ee`, `internal/client/adapters/e2ee` and `internal/client/adapters/cryptosession`.
  - `readAllowances` accepts task codes 100 to 116 only.
  - Keep `TestNoKafkaInProductionImports` and `TestGoModHasNoKafkaClient` unchanged.
- [x] **Step 5: Re-key `legacy.json`.** Use code `101` for every row whose import is one of `internal/{auth,breaker,httpx,metrics,trace,ring,tlsx}`, plus `internal/cli -> internal/router` and `internal/media -> internal/router`. For every other row, use the code of the task that deletes the importing package:

  | Importing package | Code |
  | --- | --- |
  | `router` | 106 |
  | `sequencer`, `members` | 107 |
  | `fanout`, `relay`, `inbox` | 108 |
  | `media` | 110 |
  | `store`, `keys` | 111 |
  | `registry`, `cs` | 112 |
  | `cli` | 114 |
  | `load`, `sim` | 115 |

  Copy the result to `testdata/legacy-ceiling.json`, which drops the stale `internal/proto` and Kafka rows.
- [x] **Step 6: Prune the scaffolding and move the mapping files** as listed under Files. `go build ./... && go test -count=1 ./internal/domain/... ./internal/core/... ./internal/architecture`. Expected: PASS.
- [x] **Step 7: Create `scripts/ca-gate.sh`** (`set -euo pipefail`) with the behaviour defined in "Task gate G and full gate F".
- [x] **Step 8: Gate.** Run `scripts/ca-gate.sh R0 ./internal/architecture ./internal/domain/... ./internal/core/... ./internal/contract/...`, then `scripts/ca-gate.sh --full R0`. Expected: `GATE R0 OK` twice.
- [x] **Step 9: Commit:** `refactor: realign architecture guardrails to the unit layout`.

### Task R1: Move the platform helpers and redirect the shared rules (code 101)

**Files (pure moves: package names stay the same, so only import paths change):**

| From | To |
| --- | --- |
| `internal/breaker` | `internal/platform/breaker` |
| `internal/ring` | `internal/platform/ring` |
| `internal/httpx` | `internal/platform/httpx` |
| `internal/tlsx` | `internal/platform/tlsx` |
| `internal/auth` | `internal/platform/auth` |
| `internal/metrics` | `internal/platform/observability/metrics` |
| `internal/trace` | `internal/platform/observability/trace` |

- Modify `internal/cli/upload.go:83-84`: use `proto.HeaderUser` and `proto.HeaderDevice` instead of `router.HeaderUser` and `router.HeaderDevice`.
- Modify `internal/media/media.go:139`: use `chat.ValidFileName` (from `internal/domain/chat`) instead of `router.ValidFileName`.
- Modify `internal/router/router.go:75`: replace the body of `ValidFileName` with a call to `chat.ValidFileName`. Keep the exported name for the router tests until R3d.

**Interfaces:**
- Produces: the same exported APIs under the new paths (listed in the spec's disposition table).

- [x] **Step 1: Check the rules are identical.** Confirm that `router.ValidFileName` and `domain/chat.ValidFileName` have identical logic (`len(s) <= 255 && !strings.ContainsRune(s, 0)`). If they differ, stop and report; do not choose one.
- [x] **Step 2: Move each package.** For each row, run `git mv internal/<old> internal/<new>`, then `grep -rl '"github.com/huydang/backend/internal/<old>"' --include='*.go' . | xargs sed -i '' 's#"github.com/huydang/backend/internal/<old>"#"github.com/huydang/backend/internal/<new>"#'`. Run `go build ./...` after each row.
- [x] **Step 3: Apply the two caller edits and the `ValidFileName` delegation.**
- [x] **Step 4: Clean up the allowances.** Delete every row with code 101 from `legacy.json` and from the ceiling. Run `go test -count=1 ./internal/architecture`. Expected: PASS.
- [x] **Step 5: Update the agent instructions.** In `CLAUDE.md` and `AGENTS.md`, update the package map lines for the moved packages (paths only).
- [x] **Step 6: Gate.** `scripts/ca-gate.sh R1 ./internal/platform/... ./internal/router ./internal/cs ./internal/media ./internal/keys ./internal/cli ./internal/load ./internal/sim ./cmd/chat`.
- [x] **Step 7: Commit:** `refactor: move shared helpers into platform`.

### Task R2: Move the atomic append and the sequencer into core (code 102, milestone)

**Files:**
- Create `internal/core/adapters/postgres/pool.go`: `type Pool struct{ pgx *pgxpool.Pool }`. It gets these functions from `store.go:74-133` and `:493-508`, with the same bodies:
  - `func Open(ctx context.Context, url string) (*Pool, error)`
  - `func WithPoolMax(url string, n int) string`
  - `(*Pool) PoolStats() map[string]any`
  - `Ping(ctx) error`
  - `Close()`
  - `Migrate(ctx) error`
  - `PartitionCount(ctx) (int, error)`
  - `PartitionEpoch(ctx, p int) (int64, error)`
- Create `internal/core/adapters/postgres/messages.go`: `type Messages struct{ p *Pool; SkipNotify bool }`, `func NewMessages(p *Pool) *Messages`, and `MaxSeq` and `Append` (signatures under Interfaces). The body of `Append` is `store.go:215-341` moved as is: same SQL, same lock order, same racing-duplicate branch. `msgColumns` and the row scanner come too.
- Create `internal/core/adapters/postgres/recall.go`: the private recall helpers from `store/recall.go`, plus `RecallWindow`.
- Create `internal/core/adapters/postgres/audit_tx.go`: the private in-transaction audit append that recall uses, taken from `store/audit.go`. Leave the public `Audit`, `VerifyAudit` and `AuditTail` in `store` until R7.
- Create `internal/core/adapters/postgres/codec.go`: `func messageFromRow(...) chat.Message` and `attachmentJSON(*chat.Attachment) ([]byte, error)` / `attachmentFromJSON([]byte) (*chat.Attachment, error)`, using `proto.Attachment` as the JSON codec so the column bytes stay identical.
- Create `internal/core/application/chat/{sequencer.go,ports.go,errors.go}`.
- Create `internal/domain/chat/errors.go` (add to the existing file): `var ErrIDReused = errors.New("store: client_msg_id already used in another conversation")` and `var ErrNotAllowed = errors.New("store: recall not allowed")`. Keep the message text exactly the same.
- Create `internal/domain/conversation/errors.go`: `var ErrFenced = errors.New("store: fenced by a newer epoch")`.
- Modify `internal/store/store.go`:
  - `Store` embeds a `*postgres.Pool`, holds a `*postgres.Messages`, and retains `pool *pgxpool.Pool` for legacy methods. Add a temporary adapter-only `(*postgres.Pool) LegacyPool() *pgxpool.Pool` accessor; initialize `Store.pool` from that accessor so both fields refer to the same pool. Remove the accessor when the last legacy store consumer migrates in R7. No pgx type enters an application port.
  - `Open`, `Migrate`, `Ping`, `Close`, `PoolStats`, `PartitionCount`, `PartitionEpoch`, `MaxSeq` and `Append` delegate.
  - `store.Append` maps `store.NewMessage` to `chat.NewMessage` and maps the returned `chat.Message` to `proto.Message` with `httpchat.MessageToContract`.
  - `var ErrFenced = conversation.ErrFenced`, `ErrIDReused = chat.ErrIDReused`, `ErrNotAllowed = chat.ErrNotAllowed`, and `type OutOfOrderError = chat.OutOfOrderError` are temporary aliases, removed in R7.
  - The `SkipNotify` field is forwarded to `Messages.SkipNotify`.
- Modify `internal/sequencer/sequencer.go`: `Sequencer` wraps `*appchat.Sequencer`. `New(st *store.Store)` builds `appchat.NewSequencer(st.Messages())`. Add a `(*Store) Messages() *postgres.Messages` accessor in `store`. `Append`, `EvictIdle`, `RunEviction` and `Forget` delegate and map types. `Partitions` and `PartitionOf` delegate to `domain/conversation`.
- Tests: move these by name from `internal/store/*_test.go` to `internal/core/adapters/postgres/` and change their calls to `NewMessages(pool)`:
  - `TestAppendDedupes`, `TestDedupeIsPerUser`, `TestDedupeRejectsIDReuseAcrossConvs`
  - `TestDevSeqOrder`, `TestDevSeqRetryIsDup`, `TestDevSeqScopedByIncarnation`, `TestDevSeqUniqueBackstop`, `TestDevSeqZeroIsUnchecked`
  - `TestAppendFencesOldEpoch`, `TestPartitionEpoch`, `TestPartitionCountMatches`
  - `TestRecallBlanksOriginal`, `TestRecallConcurrent`, `TestRecallRaceIsDuplicate`, `TestRecallRefused`, `TestRecallIsAudited`
  - `TestConcurrentAppendsGetDenseSeq`, `TestOutboxWrittenWithMessage`, `TestNoNotificationWithoutCommit`, `TestSkipNotify`
  - `TestMigrateIsIdempotent`, `TestWithPoolMax`, `TestPoolExhaustionIsVisible`, `TestStoreRunsAtReadCommitted`, `TestOutOfOrderErrorMessage`

  Move `TestSequencerResumesFromLog`, `TestEvictIdle`, `TestRunEvictionEvictsIdleThenStops` and `TestForgetDropsOnlyThatPartition` from `internal/sequencer/sequencer_test.go` to `internal/core/application/chat/sequencer_test.go` (package `chat_test`; tests may compose the postgres adapter). Helpers move with their first user. If a helper is still needed in the old package, copy it rather than export it.

**Interfaces:**
- Produces, in `core/application/chat/ports.go`:
  ```go
  type MessageAppender interface {
      MaxSeq(ctx context.Context, convID int64) (int64, error)
      Append(ctx context.Context, m chat.NewMessage) (chat.Message, bool, error) // bool = duplicate
  }
  ```
- Produces, in `core/application/chat/sequencer.go`:
  - `func NewSequencer(a MessageAppender) *Sequencer`
  - `(*Sequencer) Append(ctx context.Context, epoch int64, m chat.NewMessage) (chat.Message, bool, error)`
  - `(*Sequencer) EvictIdle(idle time.Duration) int`
  - `(*Sequencer) RunEviction(ctx context.Context, idle time.Duration)`
  - `(*Sequencer) Forget(p int)`

  The bodies are `sequencer.go:44-156` as they are: per-conversation mutex around allocation and append, lazy MaxSeq, cache reset on any error, no advance on a duplicate.
- Produces, in `core/adapters/postgres`: `(*Messages) MaxSeq` and `Append` satisfy `appchat.MessageAppender`, and `(*Pool) PartitionEpoch(ctx, p int) (int64, error)`.

- [x] **Step 1: Write the failing test `TestAppendRollbackLeavesNoPartialRows`** in `core/adapters/postgres/rollback_test.go`, against the **legacy** `store.Store` first so the current behaviour is pinned:
  - Append a normal message M1 (seq 1) to conv C.
  - In the test DB, create `CREATE FUNCTION chat_test_fail_outbox() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'injected'; END$$` and `CREATE TRIGGER chat_test_fail_outbox BEFORE INSERT ON outbox FOR EACH ROW WHEN (NEW.conv_id = <C>) EXECUTE FUNCTION chat_test_fail_outbox()`. Drop both in `t.Cleanup`.
  - Append a recall of M1 and assert a non-nil error.
  - Assert that `SELECT count(*) FROM messages WHERE conv_id=C` = 1, that M1's `body` is unchanged and `recalled` is false, that the `audit_log` count is unchanged, and that the `outbox` count for C equals its count after M1 was delivered and `DoneOutbox` ran.
  - Drop the trigger, append M2 through the sequencer, and assert `Seq == 2`.

  This test must **pass** against legacy code. Run it now: `go test -p 1 -count=1 -run TestAppendRollbackLeavesNoPartialRows ./internal/core/adapters/postgres`. Expected: PASS. If it fails, the legacy code already breaks the invariant: stop and report.
- [x] **Step 2: Add `TestSequencerUsesAppenderPort`** to `core/application/chat/sequencer_test.go`. It uses a small fake `MessageAppender` that records calls:
  - Two concurrent Appends to one conv get seq 1 and 2.
  - An error from Append resets the cache, so the next call asks MaxSeq again.
  - A duplicate result does not advance the sequence.

  Run it. Expected: FAIL to compile (`NewSequencer` undefined).
- [x] **Step 3: Create `Pool`, `Messages`, the codec, recall and the audit transaction**, moving the bodies as they are. Add the domain errors.
- [x] **Step 4: Create `appchat.Sequencer` and `ports.go`.** Run the Step 2 test. Expected: PASS.
- [x] **Step 5: Turn `store` and `sequencer` into delegating bridges** as described under Files. `go build ./...`.
- [x] **Step 6: Move the listed tests.** Re-point `TestAppendRollbackLeavesNoPartialRows` to `postgres.NewMessages` plus `appchat.NewSequencer`. `go test -p 1 -race -count=1 ./internal/core/... ./internal/store ./internal/sequencer`. Expected: PASS with no skips.
- [x] **Step 7: Clean up the allowances.** Remove any `legacy.json` rows with code 102. There should be none, because `store` keeps its own rows until R7.
- [x] **Step 8: Gate.** `scripts/ca-gate.sh R2 ./internal/core/... ./internal/domain/... ./internal/store ./internal/sequencer ./internal/router ./cmd/chat`, then `scripts/ca-gate.sh --full R2`.
- [x] **Step 9: Commit** `refactor: isolate atomic message persistence and sequencing in core`. **Milestone: request a review.**

### Task R3a: Move the SEND use case out of the router (code 103)

**Files:**
- Create `internal/domain/conversation/owner.go`: `type Owner struct{ Node, Addr string; Epoch int64 }`. `sequencer.Owner` becomes `type Owner = conversation.Owner` until R4. Replace the `Owner.String()` method with private `encodeOwner(Owner) string` in `sequencer`, preserving its exact encoding and teaching comment; update all Redis script callers to use it. Keep `parseOwner` there; R4 moves both codec functions.
- Create `internal/core/application/chat/send.go` and `errors.go`. Add these ports to `ports.go`.
- Create `internal/core/application/chat/send_test.go`, containing pure decision tests with fakes.
- Modify `internal/router/router.go`:
  - `handleSend` decodes the request, maps it with `httpchat.SendToDomain`, and calls `SendService.Execute`.
  - The result is mapped with `statusFor`, which now matches the `appchat` errors and the domain errors.
  - `sequence`, `modeAllows`/`isE2EE` (moved to `appchat.modes.go`), the attachment check and the ownership logic are deleted from the router.
  - `forward` stays in the router for now, as `routerForwarder`, which implements `appchat.Forwarder`.
  - `startFanout` stays, behind a `routerScheduler` that implements `appchat.DeliveryScheduler`.
- Modify `internal/router/e2ee.go`: delete it. Its logic moves to `core/application/chat/modes.go` (the on/off cache with `offTTL`, same constants).

**Interfaces:**
- Produces, in `core/application/chat/ports.go`:
  ```go
  type Membership interface{ IsMember(ctx context.Context, convID int64, user string) (bool, error) }
  type EncryptionModes interface{ E2EESince(ctx context.Context, conv int64) (since int64, on bool, err error) }
  type Attachments interface{ AttachmentFor(ctx context.Context, user string, claim chat.Attachment) (chat.Attachment, error) }
  type Ownership interface {
      Epoch(p int) (int64, bool)
      Owner(ctx context.Context, p int) (conversation.Owner, bool, error)
      TryAcquireWithinShare(ctx context.Context, p int) (int64, bool, error)
      Fenced(ctx context.Context, p int, epoch, seen int64) error
  }
  type PartitionEpochs interface{ PartitionEpoch(ctx context.Context, p int) (int64, error) }
  type Forwarder interface{ Send(ctx context.Context, owner conversation.Owner, cmd SendCommand) (SendResult, error) }
  type DeliveryScheduler interface{ Schedule(ctx context.Context, m chat.Message) }
  ```
- Produces, in `send.go`:
  ```go
  type SendCommand struct { Caller identity.Caller; Message chat.NewMessage; Forwarded bool }
  type SendResult  struct { ClientMsgID, ServerMsgID string; ConvID, Seq, TS int64 }
  type SendDeps    struct { Node string; Members Membership; Modes EncryptionModes; Attachments Attachments;
                            Owners Ownership; Epochs PartitionEpochs; Seq *Sequencer; Forward Forwarder; Deliver DeliveryScheduler }
  func NewSendService(d SendDeps) *SendService
  func (s *SendService) Execute(ctx context.Context, cmd SendCommand) (SendResult, error)
  ```
- Produces, in `errors.go`: `ErrForbidden`, `ErrBadRequest`, `ErrRetry`, `ErrAttachmentUnusable`. The router maps them as follows:

  | Error | Status | Code |
  | --- | --- | --- |
  | `ErrForbidden` | 403 | `forbidden` |
  | `ErrBadRequest`, `ErrAttachmentUnusable`, `chat.ErrIDReused` | 400 | `bad_request` |
  | `ErrRetry` | 503 | `retry` |
  | `*chat.OutOfOrderError` | 409 | `out_of_order` with `Expect` |
  | `chat.ErrNotAllowed` | 409 | `not_allowed` |
  | any other error | 500 | `retry` |

  `ref = ClientMsgID` in every case.
- The order inside `Execute` follows `router.go:301-472` exactly. A membership error is `ErrRetry`; not a member is `ErrForbidden`.
  1. Membership.
  2. Encryption mode, only when `Kind == ""` and `Sealed` is empty. A mode error is `ErrRetry`; mode on is `ErrBadRequest`.
  3. Attachment. `store.ErrMediaUnusable` maps to `ErrAttachmentUnusable` in the legacy adapter; any other error is `ErrRetry`.
  4. Ownership. If not mine and another node owns it: `Forwarded` gives `ErrRetry`, otherwise `Forward.Send`. If not mine and this node owns it: `ErrRetry`. If not owned: `TryAcquireWithinShare`.
  5. `Seq.Append(epoch)`. `conversation.ErrFenced` triggers `PartitionEpoch` and then `Fenced`, and returns `ErrRetry`.
  6. `Deliver.Schedule`.
  7. Return the result.

- [x] **Step 1: Pin the existing behaviour.** Run `go test -p 1 -race -count=1 ./internal/router` and record the pass list, which includes `TestNonMemberIsForbidden`, `TestForwardToOwner`, `TestForwardIsResigned`, `TestRecallForwardedKeepsNotAllowed`, `TestOutOfOrderIs409`, and the e2ee and attachment tests.
- [x] **Step 2: Write the failing tests in `send_test.go`.**
  - `TestForwardedRequestNeverForwardsAgain`: the fake Ownership says another node owns the partition and `Forwarded=true`. Assert `ErrRetry` and zero Forwarder calls.
  - `TestCancelledRequestStillDelivers`: cancel the ctx inside the fake `Deliver.Schedule`, and assert Schedule was called once with the committed message. The scheduler implementation must detach; that is asserted in R5.
  - `TestSendOrderOfChecks`: a table test. Not a member gives `ErrForbidden` before any mode or attachment call. A mode error gives `ErrRetry`. An unusable attachment gives `ErrAttachmentUnusable` before any ownership call.
  - `TestFencedHealsAndRetries`: Append returns `conversation.ErrFenced`. Assert `Fenced(p, epoch, seen)` is called and `ErrRetry` is returned.

  Add `TestMessageMappingRoundTrip` to `core/adapters/http/chat/mapping_test.go`. It covers a nil versus a set attachment, nil versus empty `Sealed`, `Kind ""`, and `TS` in ms, and asserts that domain to contract and back gives a `reflect.DeepEqual` match. Expected: compile failure.
- [x] **Step 3: Implement `send.go`, `modes.go`, `errors.go` and `ports.go`.** Run `go test -count=1 ./internal/core/application/chat`. Expected: PASS.
- [x] **Step 4: Rewire the router** as described under Files. In `cmd/chat/core.go` nothing changes yet, because `router.New` builds the service internally from `Config`.
- [x] **Step 5: Run the router tests.** `go test -p 1 -race -count=1 ./internal/router`. Expected: the same pass list as Step 1.
- [x] **Step 6: Gate.** `scripts/ca-gate.sh R3a ./internal/core/... ./internal/router ./internal/sequencer ./cmd/chat`.
- [x] **Step 7: Commit:** `refactor: extract the SEND use case from HTTP routing`.

### Task R3b: Move SYNC and INBOX (code 104)

**Files:**
- Create `internal/core/application/chat/sync.go` and `inbox.go`, and add their ports to `ports.go`.
- Create `internal/core/adapters/postgres/reads.go`: `Range` and `SendersIn`, moved from `store.go:510-533` and returning `[]chat.Message`. The store bridge delegates.
- Modify the router: `handleSync`, `syncRange` and `handleInbox` become thin. `pageByBytes` stays in the router, because it is a wire-byte rule (it marshals the JSON form).

**Interfaces:**
- Produces:
  ```go
  type MessageReader interface{ Range(ctx context.Context, convID, fromSeq int64, limit int) ([]chat.Message, error) }
  type SeqReader interface{ MaxSeq(ctx context.Context, convID int64) (int64, error) }
  type InboxReader interface{ List(ctx context.Context, user string, limit int) ([]chat.InboxItem, error)
                              Receipts(ctx context.Context, conv int64) ([]chat.ReceiptState, error) }
  type SyncDeps struct{ Members Membership; Primary MessageReader; Replica MessageReader /* nil = none */; Seqs SeqReader; Inbox InboxReader; PageSize int; Metrics SyncMetrics }
  type SyncMetrics interface{ FromReplica(); PrimaryFallback() }
  func (s *SyncService) Range(ctx context.Context, caller identity.Caller, conv, from int64) ([]chat.Message, error)
  func (s *SyncService) Receipts(ctx context.Context, caller identity.Caller, conv int64) ([]chat.ReceiptState, error) // excludes the caller's own receipt
  func (s *InboxService) List(ctx context.Context, caller identity.Caller) ([]chat.InboxItem, error) // limit 50
  ```
- Add to `domain/chat`: `type InboxItem struct{ ConvID, LastSeq, ReadSeq, Unread int64 }`, which mirrors the fields of `proto.InboxItem`, and `type ReceiptState struct{ ConvID int64; User string; DeliveredSeq, ReadSeq int64 }`, which mirrors `proto.ReceiptMsg`. Add the matching mappers to `httpchat/mapping.go`.
- The page size stays `proto.SyncPageSize` (200), injected by the adapter, the same way the frontend adapter supplies its page size. The byte budget `proto.SyncPageBytes` and the `MaxFrame` receipt trim stay in the router or HTTP adapter.

- [x] **Step 1: Write the failing test `TestReplicaReadYourWrites`** (pure, with fakes). If the replica returns rows ending before the primary's MaxSeq and fewer than the page size, the result comes from the primary and `PrimaryFallback` is counted once. If the replica returns a full page, it is used and `FromReplica` is counted. If the replica errors, the result falls back to the primary. Expected: compile failure.
- [x] **Step 2: Implement the services and the postgres reads**, then rewire the router.
- [x] **Step 3: Move `TestSendersIn` to `core/adapters/postgres`, then run the router, replica and postgres tests.** `go test -p 1 -race -count=1 ./internal/router ./internal/core/... ./internal/store`, including `TestPageByBytes`, `TestSyncReadsYourWrites` and `TestSyncServedByReplicaWhenFresh`, with the replica env set. Expected: PASS with no skips.
- [x] **Step 4: Gate and commit.** `scripts/ca-gate.sh R3b ./internal/core/... ./internal/router ./internal/store ./cmd/chat`. Commit: `refactor: extract sync and inbox reads`.

### Task R3c: Move the receipts (code 105)

**Files:**
- Create `internal/core/application/chat/receipts.go`, and move `router/senders.go` to `core/application/chat/senders.go`. It is a singleflight range cache, which the application allowlist permits.
- Modify the router: `cursorRequest`, `handleRead`, `handleDelivered`, `moveReceipts` and `notifyReceipt` become calls to `ReceiptService`.

**Interfaces:**
- Produces:
  ```go
  type CursorMove struct{ DeliveredFrom, DeliveredTo, ReadFrom, ReadTo int64 } // Moved() and Range() copied from inbox.CursorMove
  type Cursors interface{ MoveReceipts(ctx context.Context, user string, conv, delivered, read int64) (CursorMove, error)
                          MarkRead(ctx context.Context, user string, convID, seq int64) error }
  type Senders interface{ SendersIn(ctx context.Context, convID, from, to int64, except string) ([]string, error) }
  type ReceiptPublisher interface{ DeliverReceipt(ctx context.Context, rc chat.ReceiptState, users []string) error }
  type ReceiptRunner interface{ Run(job func(ctx context.Context)) bool } // the bulkhead; false = shed
  func (s *ReceiptService) Read(ctx context.Context, caller identity.Caller, conv, upTo int64) error
  func (s *ReceiptService) Delivered(ctx context.Context, caller identity.Caller, conv, upTo int64) error
  ```
- `upTo` is clamped to MaxSeq inside the service, as `cursorRequest` does today. A false return from `Run` increments the `ReceiptsShed` metric, through a `ReceiptMetrics{ Shed() }` port.
- Keep `maxSenderLoads = 4` and `DefaultMaxReceipts = 64` with their comments. The legacy `inbox.Inbox` gets a thin `CursorMove` mapping in the router-side adapter until R5.

- [x] **Step 1: Write the failing test `TestReadIsClampedAndOwnReceiptExcluded`** (fakes): reading up to 999 when MaxSeq is 5 marks 5. Also write `TestReceiptShedCounts`: a `Run` returning false increments Shed. Expected: compile failure.
- [x] **Step 2: Implement it and rewire the router.** Run `go test -p 1 -race -count=1 ./internal/router ./internal/core/...`, which must include `TestReadIsClamped` and `TestReceiptsHaveTheirOwnBulkhead`. Expected: PASS.
- [x] **Step 3: Gate and commit.** `scripts/ca-gate.sh R3c ./internal/core/... ./internal/router ./cmd/chat`. Commit: `refactor: extract receipt use cases`.

### Task R3d: Turn the router into `core/adapters/http/chat` (code 106)

**Files:**
- Move everything left in `internal/router/*.go` into `internal/core/adapters/http/chat/`:
  - `handler.go`: `Handler()`, the routes, `withTrace`, `requireSigned`, the handlers and `statusRecorder`.
  - `errors.go`: `statusFor` and `errorFromOwner`.
  - `forward.go`: `routerForwarder` renamed to `Forwarder`, with the breakers, `forwardTimeout = 3s` and the re-signing.
  - `bulkhead.go`: `background`, `receiptJob`, `runIn`, `Wait`, `DefaultMaxFanouts`, `DefaultMaxReceipts`.
  - `scheduler.go`: `startFanout` as `Scheduler`, which implements `appchat.DeliveryScheduler`.
- Move all `internal/router/*_test.go` files to the same package. Delete `internal/router`.
- Modify `cmd/chat/core.go`: build `appchat.NewSendService`, `SyncService`, `InboxService` and `ReceiptService` explicitly from their ports, then `httpchat.New(httpchat.Config{...})`. The flags and shutdown order are unchanged: `srv.Shutdown`, `background.Wait`, `rt.Wait`, then `leases.Release`.
- Modify `internal/cli` and `internal/media` if they still reference `router` (R1 should have removed these).

**Interfaces:**
- Produces: `httpchat.Config{ Node, Addr string; Send *appchat.SendService; Sync *appchat.SyncService; Inbox *appchat.InboxService; Receipts *appchat.ReceiptService; AuthSecret []byte; MaxFanouts, MaxReceipts int }`, `httpchat.New(cfg Config) *Handler`, `(*Handler) Handler() http.Handler`, `(*Handler) Wait()`, and `(*Handler) Scheduler(deliver func(ctx context.Context, m chat.Message) error, done func(ctx context.Context, conv, seq int64) error, skipFanout bool) appchat.DeliveryScheduler`. This keeps the existing bulkhead and the metrics.

- [x] **Step 1: Move the files** with `git mv`, change the package clause to `chat`, and rename `Router` to `Handler`. Adjust the moved tests' constructors to go through a test helper `newTestHandler(t, legacyDeps)` in `testutil_test.go`.
- [x] **Step 2: Rewrite the composition in `cmd/chat/core.go`.** `go build ./...`.
- [x] **Step 3: Run `go test -p 1 -race -count=1 ./internal/core/... ./cmd/chat`.** Expected: every router test name passes under the new package. Check with `scripts/ca-gate.sh R3d ./internal/core/... ./cmd/chat`, then compare names: `comm -23 <(sort old router names) <(sort new)` must print nothing.
- [x] **Step 4: Clean up the allowances.** Remove the code-106 rows. Update the `CLAUDE.md` trace path to `contract/proto → cs → core/adapters/http/chat → core/application/chat → core/adapters/postgres → delivery`.
- [x] **Step 5: Commit:** `refactor: move chat HTTP handlers into the core adapter`.

### Task R4: Ownership, leases and membership (code 107)

**Files:**

| From | To |
| --- | --- |
| `sequencer/lease.go` policy: fair share, renew loop, `handOffCooldown`, `Held`, `Tick`, `Run`, `TryAcquire*`, `Fenced`, `Release` | `core/application/chat/ownership.go` (`type OwnershipManager`) |
| `sequencer/lease.go` Redis scripts and `parseOwner`/`encodeOwner` | `core/adapters/redis/leases.go` |
| `sequencer/peers.go` | `core/adapters/redis/peers.go`. `parsePeer` still accepts old three-field entries |
| `sequencer/etcd.go` | `core/adapters/etcd/leases.go`. `EtcdEpochBase = 1<<40` |
| `members/members.go` cache, singleflight, TTL, invalidation race guard | `core/application/conversation/cache.go` (`type MembershipCache`) |
| `members` pub/sub `Listen` and `Channel = "members"` | `core/adapters/redis/membership.go` |
| `store.IsMember` and `store.Members` | `core/adapters/postgres/membership.go` |

Delete `internal/sequencer` and `internal/members`. Update `cmd/chat/core.go` and all remaining production and test consumers, including `internal/load`, `internal/sim`, `internal/cs`, and `internal/cli` tests, to use the migrated APIs before deletion.

**Interfaces:**
- Produces, in `core/application/chat/ports.go`:
  ```go
  type LeaseBackend interface {
      Acquire(ctx context.Context, p int, node, addr string) (epoch int64, ok bool, err error)
      Renew(ctx context.Context, p int, me conversation.Owner) (bool, error)
      Release(ctx context.Context, p int, me conversation.Owner) error
      Fence(ctx context.Context, p int, me conversation.Owner, seen int64) error
      Owner(ctx context.Context, p int) (conversation.Owner, bool, error)
      Owners(ctx context.Context) ([]conversation.Owner, error)
  }
  // The live-core directory is a second port: leases may be in etcd while the directory stays in Redis (ZL-M8).
  type PeerDirectory interface {
      Heartbeat(ctx context.Context, self Peer) error
      LivePeers(ctx context.Context) ([]Peer, error)
      Leave(ctx context.Context, self Peer) error
  }
  type Peer struct{ Node, Addr string } // copied fields from sequencer.Peer
  func NewOwnership(node, addr string, b LeaseBackend, dir PeerDirectory, onLost func(p int), opts ...OwnershipOption) *OwnershipManager
  ```
  (Recorded deviation, R4: the single `LeaseBackend` of the first draft is split in two, `LeaseBackend` and `PeerDirectory`, because etcd holds only the leases while the directory stays in Redis. `Claim` is policy on top of `Heartbeat`/`LivePeers`, so it stays on `OwnershipManager`. `WithClock` is the one option, for the clock-skew test.)
  **Derive the method set from the actual Redis and etcd calls in `lease.go` and `etcd.go`.** If a call doesn't fit the list above, change the list in this plan first and record the change in the commit body. Never pass `*redis.Client` into application code.
- `*OwnershipManager` exposes `Epoch`, `Owner`, `TryAcquire`, `TryAcquireWithinShare`, `Fenced`, `Held`, `Tick`, `Run` and `Release`, with the legacy `Leases` signatures. It satisfies `appchat.Ownership`.
- Produces, in `core/application/conversation/ports.go`: `type MemberStore interface{ Members(ctx context.Context, conv int64) ([]string, error) }`. `MembershipCache` exposes `Members`, `IsMember`, `Invalidate(conv int64)` and `Loads() int64`, and satisfies `appchat.Membership`.

- [x] **Step 1: Write the failing architecture fixture test `TestOwnershipHasNoBackendImports`.** It asserts that `readGraph("../..")["internal/core/application/chat"]` contains no `go-redis` import and no `net/http` import. It must pass after the move. Then move the tests by name:
  - `TestLeaseHandover`, `TestRenewFailsAfterTakeover`, `TestFencedKeepsNewerEpoch`, `TestNoRegrabAfterHandOff`, `TestGracefulStopHandsOverAtOnce`, `TestRestartRebalances`, `TestSurvivorsTakeOver`, `TestThirdCoreJoinsBalancedPair`, `TestThreeCoresConverge`, `TestLeasesRunAcquiresAndStops`, `TestClaimRefusesDuplicateNode`, `TestDirectoryIgnoresWallClockSkew`, `TestPeerMemberHasTwoFields`, `TestParsePeer*` go to `core/adapters/redis`. They are integration tests that compose `appchat.NewOwnership` with the Redis backend.
  - `TestEtcd*` and `TestNewEtcdLeasesUsesEtcdEpochs` go to `core/adapters/etcd`.
  - The members tests, including `TestLoadAfterInvalidationIsNotShared`, go to `core/application/conversation` (pure, with fakes where they exist today) and `core/adapters/redis` (pub/sub).
  - `TestHandoverUnderLoad` goes to `core/adapters/http/chat`.
  - `TestRangeAndMembers` goes to `core/adapters/postgres`, now that both `Range` (R3b) and `Members` are there.
- [x] **Step 2: Split policy from backend**, as in the table. `go build ./...`.
- [x] **Step 3: Run the tests.** `go test -p 1 -race -count=1 ./internal/core/...` with Redis and etcd. Expected: PASS with no skips.
- [x] **Step 4: Gate and commit.** `scripts/ca-gate.sh R4 ./internal/core/... ./cmd/chat`. Remove the code-107 rows. Commit: `refactor: separate ownership and membership policy from backends`.

### Task R5: Direct delivery, outbox and sweeper (code 108, milestone)

**Files:**
- Create `internal/contract/presence/presence.go`:
  - `const TTL = 30 * time.Second`
  - `func SessionsKey(user string) string`, which returns `"sess:" + user` (copied from `registry.key`, with the same braces if any)
  - `func DeliveryChannel(db int, node string) string`, whose body comes from `fanout.ChannelFor`; take the DB number from the client options in the adapter
  - `type Session struct{ Device, Node string }`
- Create `internal/core/application/delivery/fanout.go`, `receipts.go`, `scheduler.go`, `sweeper.go` and `ports.go`.
- Create `internal/core/adapters/redis/inbox.go`, `receipts.go`, `presence.go` (Lookup and batched lookup only) and `publisher.go`. Create `internal/core/adapters/postgres/outbox.go` with `DoneOutbox`, `ClaimStale`, `OutboxBatcher` and `OutboxSize`. The `Listen` notification helper goes to `postgres/listen.go`.
- Delete `store.OutboxPartition`, which no production code calls since the Kafka removal, along with `TestOutboxPartitionOrder` and `TestOutboxPartitionIgnoresBackoff`. Remove those two names from `test-names.baseline` and say why in the commit body. `OutboxKey` and `DeleteOutbox` stay, because `OutboxBatcher` uses them. They move to `postgres/outbox.go` together with `TestDeleteOutbox`.
- Delete `internal/fanout`, `internal/relay` and `internal/inbox`. `internal/registry` keeps only `Register`, `Refresh` and `Unregister` for `cs` until R8, re-implemented on top of `contract/presence`.
- The bulkhead and scheduler move out of `httpchat` into `appdelivery.Scheduler`. `httpchat` keeps no delivery code.

**Interfaces:**
- Produces, in `core/application/delivery/ports.go`. These are batch methods with domain values, with Redis pipelining hidden inside the adapter:
  ```go
  type Members interface{ Members(ctx context.Context, conv int64) ([]string, error) }
  type Inbox interface{
      BumpMany(ctx context.Context, users []string, convID, seq, ts int64) error
  }
  type Session struct{ User, Device, Node string } // app-owned; the redis adapter maps from contract/presence.Session
  type Presence interface{ LookupMany(ctx context.Context, users []string) ([]Session, error) }
  type Publisher interface{
      PublishMessage(ctx context.Context, node string, m chat.Message, to []Session) error
      PublishReceipt(ctx context.Context, node string, rc chat.ReceiptState, to []Session) error
  }
  type OutboxCompletion interface{ DoneOutbox(ctx context.Context, convID, seq int64) error }
  type StaleOutbox interface{ ClaimStale(ctx context.Context, olderThan time.Duration, limit int, fn func(chat.Message) error) (int, error) }
  type Tracing interface{ Detach(from context.Context) context.Context } // copies the traceparent onto a fresh ctx
  ```
  (Recorded deviation, R5: `Inbox.BumpMany`, `Presence.LookupMany` and the per-node `Publisher` calls are replaced by `Recipients{BumpAndLocate, Locate}` and a batch `Publisher{PublishMessage, PublishReceipt}` taking `map[string][]Target`, because the legacy fan-out bumps every inbox, moves the sender's cursor and looks up every session in ONE pipeline and publishes in a second; separate ports would have made it four round trips. `Scheduler` takes a `SchedulerConfig{MaxFanouts, MaxReceipts, Skip}` and a `Tracing{From, With, ID}` port, and owns both bulkheads, so `httpchat` keeps no delivery code. `Sweeper` exposes `Wake`/`Drain`/`Pending`; the LISTEN reconnect loop is `corewire.ListenOutbox`.)
  **Derive `BumpMany`, `LookupMany` and the Publisher batching from the actual pipeline in `fanout.Deliver` (`fanout.go:72-149`).** Each port method must perform the same Redis round trips as today. Count them in a test (see Step 1).
- Produces:
  - `func NewFanout(m Members, in Inbox, p Presence, pub Publisher) *Fanout` with `Deliver(ctx, chat.Message) error` and `DeliverReceipt(ctx, chat.ReceiptState, users []string) error`.
  - `func NewScheduler(f *Fanout, done OutboxCompletion, tr Tracing, maxFanouts int, skip bool, m SchedulerMetrics) *Scheduler` with `Schedule(ctx, chat.Message)`, `RunReceipt(job func(ctx)) bool` and `Wait()`. It satisfies `appchat.DeliveryScheduler` and `appchat.ReceiptRunner`.
  - `func NewSweeper(s StaleOutbox, f *Fanout, staleAfter time.Duration) *Sweeper` with `Run(ctx)` and `SweepOnce(ctx) (int, error)`. `Listen` stays an adapter (`postgres.Listen`), wired in `cmd`.

- [x] **Step 1: Write the failing tests.**
  - `TestDuplicateSendStillStartsFanout` already exists (from the Kafka removal) in the HTTP chat adapter. Keep it as is. It must pass unchanged once the scheduler is `appdelivery.Scheduler`.
  - `TestScheduleDetachesFromCaller` (in `appdelivery`, pure): cancel the caller ctx right after `Schedule`. Assert the fanout job sees a ctx that is not cancelled and carries the same traceparent.
  - `TestFanoutRoundTrips` (in `core/adapters/redis`): use a Redis `Hook` that counts pipelines. Delivering to a 3-member conversation uses the same number of round trips as the legacy `fanout` at R4's commit. Record that number in the test as a constant, with a comment saying where it came from.
- [x] **Step 2: Move the tests by name.**
  - Inbox, registry and fanout tests, `TestFanoutSpillsWhenFull`, `TestNoBackgroundAfterWait`, `TestUnregisterFromStaleNode` and `TestSweeperDeliversWhenFastPathDies` go to their new owners.
  - The `TestOutboxCompletion*` tests, `TestDoneOutboxDeletesOnlyThatRow`, `TestClaimStaleCarriesRecall`, `TestOutboxKeepsFailedRows`, `TestFailingOutboxRowBacksOff`, `TestOutboxSkipLocked`, `TestListenGetsCommitNotification`, `TestHotQueriesUseTheirIndex` and `TestWriteSkewNeedsAConstraintOrSerializable` go to `core/adapters/postgres`.
- [x] **Step 3: Implement it.** Rewire `cmd/chat/core.go`'s `startBackground` and the shutdown. The drain order is unchanged.
- [x] **Step 4: Check the tests.** `go test -p 1 -race -count=1 ./internal/core/... ./internal/cs ./cmd/chat`. Expected: PASS with no skips. `drain_test.go` must pass.
- [x] **Step 5: Gate and commit.** `scripts/ca-gate.sh R5 ./internal/core/... ./internal/contract/... ./internal/registry ./internal/cs ./cmd/chat`, then `--full R5`. Remove the code-108 rows. Commit: `refactor: isolate direct delivery and outbox recovery`. **Milestone: request a review.**

### Task R6a: Media upload and download (code 109)

**Files:**
- Create `internal/core/application/media/{media.go,upload.go,download.go,attachments.go,ports.go}`.
- Create `internal/core/adapters/http/media/{handler.go,range.go,mapping.go}`, `internal/core/adapters/postgres/media.go` and `internal/core/adapters/filesystem/blobs.go`.
- `media.go` contains `type Media` with the fields of `store.Media` and the errors `ErrNoMedia`, `ErrSizeMismatch`, `ErrMediaUnusable` and `ErrMediaComplete`, with the same messages.
- `internal/media/media.go` keeps only the processor (R6b). `store/media.go` delegates to the postgres adapter.
- `AttachmentFor` moves to `appmedia.AttachmentService` and satisfies `appchat.Attachments`. Wire it in `cmd` and replace the store-based legacy adapter from R3a.

**Interfaces:**
- Produces, in `appmedia/ports.go`:
  ```go
  type Repository interface{
      CreateMedia(ctx context.Context, m Media) (Media, error)
      Media(ctx context.Context, id string) (Media, error)
      MarkChunk(ctx context.Context, id string, n int) error
      ForgetChunks(ctx context.Context, id string, ns ...int) error
      Chunks(ctx context.Context, id string) ([]int, error)
      CompleteMedia(ctx context.Context, id string) error // also creates the job, one transaction
      CanReadMedia(ctx context.Context, id, user string) (bool, error)
  }
  type Blobs interface{
      WriteChunk(ctx context.Context, mediaID string, n int, r io.Reader) (written int64, err error)
      ChunkExists(mediaID string, n int) (bool, error)
      Assemble(ctx context.Context, mediaID string, chunks int, h hash.Hash) error // hashes while assembling
      Open(mediaID string) (io.ReadSeekCloser, int64, error)
      Remove(mediaID string) error
  }
  ```
  **Derive the Blobs methods from the actual filesystem calls in `media.go:99-576`.** Rename for clarity only. Callers never pass a path; the adapter owns `dir`.
- Use cases: `UploadService` has `Init`, `PutChunk`, `Status` and `Complete`, and `DownloadService.Open(ctx, caller, id)` returns a `Download{Media; Body io.ReadSeekCloser; Size int64}`. Keep 512 KiB chunks, the 200 MiB cap, content addressing, the MIME policy and quarantine. HTTP keeps `Range`/`HEAD` semantics, status codes and `WithAuth` behaviour.

- [x] **Step 1: Add the contract tests.** `TestDownloadHeadAndRange` in `httpmedia`: HEAD, `bytes=0-9`, `bytes=-5`, and an unsatisfiable range (416 with `Content-Range: bytes */<size>`). Assert the headers and status against values captured from the legacy handler in the same test run (run it once on the legacy handler to fill in the expected table, then hard-code the table).
- [x] **Step 2: Move these tests by name:** `TestUploadResumeDownload`, `TestLostChunkFileIsResent`, `TestFinishedFileNeverReplaced`, `TestReadFollowsConversation`, `TestNULInNameIsBadRequest`, `TestMediaTrustsTheTokenNotTheHeader`, the store media tests (`TestCreateMediaIsContentAddressed`, `TestChunksAndComplete`, `TestMarkChunkAfterComplete`, `TestAttachmentRules`) and the router's `media_test.go`.
- [x] **Step 3: Implement it and rewire.** Then `go test -p 1 -race -count=1 ./internal/core/... ./internal/media ./internal/store ./cmd/chat`. Expected: PASS.
- [x] **Step 4: Gate and commit.** `scripts/ca-gate.sh R6a ./internal/core/... ./internal/media ./internal/store ./cmd/chat`. Commit: `refactor: separate media use cases from HTTP and filesystem`.

**Executed (R6a deviations, details in `docs/qa/units-layout/R6a.md`):** `Blobs` is `PutChunk`/`Assemble`/`DropChunks`/`Open` with `accept` callbacks (the policy stays in the use case; `ChunkExists` has no legacy caller); an `Auditor` port was added for the pre-R7 audit chain; `appmedia.ErrMediaUnusable` also matches the new domain `chat.ErrAttachmentUnusable`, which `appchat.ErrAttachmentUnusable` aliases; the code-109 rows are removed at R6b as step 4 of R6b says.

### Task R6b: Media saga (code 110, milestone)

**Files:**
- Create `internal/core/application/media/processor.go` and `job.go`. `job.go` holds `Job`, `StepOutcome`, `ErrNoJob`, the step and state constants, and `JobMaxAttempts = 5`, copied from `store/jobs.go:24-57`.
- Create `internal/core/adapters/postgres/jobs.go` (`RunJob` and `JobState`, same SQL and same `SKIP LOCKED`, with the callback inside the transaction), and `internal/core/adapters/filesystem/{scanner.go,preview.go}`.
- Delete `internal/media` and `store/jobs.go`.

**Interfaces:**
- Produces: `type JobRunner interface{ RunJob(ctx context.Context, run func(Job) StepOutcome, compensate func(Job, error) error) error }`, `type Scanner interface{ Scan(ctx context.Context, mediaID string) error }` and `type Previewer interface{ Preview(ctx context.Context, mediaID string) error }`, plus `func NewProcessor(j JobRunner, s Scanner, p Previewer, blobs Blobs) *Processor` with `Run(ctx)` and `Once(ctx) error`. Derive Scanner and Previewer from `process.go:63-160`.

- [x] **Step 1: Write the failing tests** (real Postgres, in `core/adapters/postgres`):
  - `TestCompleteMediaAndJobCreationRollbackTogether`: a trigger on `media_jobs` raises an error. After that, `CompleteMedia` returns an error, `media.complete` is still false, and no job row exists. Use the same trigger technique as R2.
  - `TestConcurrentProcessorsCannotAdvanceSameJob`: two goroutines call `RunJob` against one due job. Exactly one callback runs; the other gets `ErrNoJob`.
- [x] **Step 2: Move these tests:** `TestRunJob*`, `TestJobStateUnknownMedia`, `TestSagaHappyPath`, `TestSagaResumesAfterCrash`, `TestSagaCompensatesOnScanFailure`, and the scanner boundary tests.
- [x] **Step 3: Implement it.** Do not replace the locked callback with claim-then-release. Run `go test -p 1 -race -count=1 ./internal/core/...`. Expected: PASS.
- [x] **Step 4: Gate and commit.** `scripts/ca-gate.sh R6b ./internal/core/... ./cmd/chat`, then `--full R6b`. Remove the code-109 and code-110 rows. Commit: `refactor: isolate media saga policy without changing lock semantics`. **Milestone: request a review.**

**Executed (R6b deviations, details in `docs/qa/units-layout/R6b.md`):** `NewProcessor(j, s, p)` has no `Blobs` parameter (`Previewer.Remove` is the compensation); `Previewer`/`Scanner` take the media id; the saga's crash test wraps the real previewer instead of using a private hook; `store/jobs_test.go`'s key-directory test moved to `devices_test.go`.

### Task R7: Identity, keys and audit (code 111)

**Files:**
- Create `internal/core/application/identity/{keys.go,mailbox.go,records.go,ports.go}`. `records.go` holds `DeviceKeys`, `PreKey`, `DeviceBundle`, `Mail` and `ErrNoDevice`, copied from `store/keys.go:16-44`.
- Create `internal/core/application/audit/{service.go,records.go,ports.go}`. `records.go` holds `Event`, `Row` and `Report`, with `time.Time` and raw `[]byte` hashes, and `Rows` as an int count.
- Create `internal/core/adapters/http/keys/{handler.go,mapping.go}` and `internal/core/adapters/postgres/{keys.go,audit.go}`.
- `EnableE2EE` and `E2EESince` go to `postgres/keys.go`. They satisfy `appchat.EncryptionModes`.
- Delete `internal/keys` and `internal/store`: everything in `store` has a new home by now. Migrate every remaining production and test consumer, including load, sim, cs, and client tests, before deletion. Remove the temporary error and type aliases and `LegacyPool` accessor from R2.
- `cmd/chat/{audit.go,migrate.go,core.go}` use `postgres.Open`, `appaudit` and `httpkeys`.

**Interfaces:**
- Produces: `KeyDirectory` with `PublishKeys`, `Bundles`, `Devices`, `PreKeyCount` and `ConvDevices`, and `Mailbox` with `PostMail`, `FetchMail` and `AckMail`. These ports carry the exact signatures of `store/keys.go:51-225`, with the records retyped to `appidentity`. Services take an `identity.Caller` that was verified by the HTTP adapter (`platform/auth.Caller`), never a user claimed in the request body. `appaudit.Store` has `Audit`, `VerifyAudit` and `AuditTail`, with the signatures of `store/audit.go:85-152`.

- [x] **Step 1: Write the test `TestRecordsPreserveAuditVerificationData`** (kept under its baseline name; it lives in the Postgres adapter package, beside the code it verifies). It is the deleted domain test from R0, recreated against the new records and the postgres adapter, with a microsecond `At` and binary hashes.
- [x] **Step 2: Move these tests:** `TestPrekeyPopIsOnce`, `TestReinstallDropsOldPrekeys`, `TestBundlesCoverEveryDevice`, `TestDevicesListsWithoutPopping`, `TestMailUntilAck`, `TestAckDeletesOnlyWhatWasRead`, `TestMailSenderIsTheCaller`, `TestConvKeysAreMembersOnly`, `TestEnableE2EEIsOneWayFromNow`, `TestAuditChainVerifies`, `TestAuditRowsAreAppendOnly`, `TestConcurrentAuditKeepsChainLinear`, `TestTamperedRowIsDetected`, `TestDeletedRowIsDetected`, the `cmd/chat` audit tests, and the auth configured and unconfigured cases.
- [x] **Step 3: Implement it and delete `store` and `keys`.** `go build ./... && go test -p 1 -race -count=1 ./internal/core/... ./cmd/chat`. Expected: PASS.
- [x] **Step 4: Gate and commit.** `scripts/ca-gate.sh R7 ./internal/core/... ./cmd/chat`. Remove the code-111 rows. Commit: `refactor: isolate identity key and audit boundaries`.

**Executed (R7 deviations, details in `docs/qa/units-layout/R7.md`):** the application packages take a `Caller` and own the validation that used to live in the HTTP handler (key sizes, prekey and mail limits, empty batches); the handler maps `ErrBadRequest`, `ErrNotMember` and `ErrNoDevice` to the old status codes. `corewire.Config` now takes `*postgres.Pool` plus a `*postgres.Messages` (so `SkipNotify` is set on the messages repository, where it lives) and `corewire.NewKeys` wires `/keys/`. The tests moved by name; `TestKeysAuthConfiguredAndUnconfigured`, `TestPublishUsesTheCallerAndChecksSizes`, `TestConvKeysRefuseNonMembers`, `TestMailPostSetsSenderAndChecksLimits` are new.

### Task R8: The cs unit (code 112, milestone)

**Files:**

| From | To |
| --- | --- |
| `cs/retrybudget.go`, `cs/ratelimit.go`, core-selection order (`next`, the breaker choice in `call`), cursor coalescing rules (`queueCursor` and `flushCursors` decisions) | `internal/cs/application/session/{retry.go,rate.go,cores.go,cursors.go}`. Pure: no `net`, no `http`, no `redis` |
| `cs/cs.go` `Serve`, `handle`, `authenticated`, `dispatch`, `relay`, `add`, `remove`, `lookup`, `closeAll`, `Sessions`, `Subscribed`; `cs/session.go`; `cs/compat.go` | `internal/cs/adapters/tcp/{server.go,session.go,compat.go}` |
| `cs.go` `call` and `decodeResponse`, including the 5 s call timeout and the breakers | `internal/cs/adapters/corehttp/client.go` |
| `cs.go` `deliverLoop`, `CheckNodeFree`; registry `Register`, `Refresh`, `Unregister` | `internal/cs/adapters/redis/{subscriber.go,presence.go}`, built on `contract/presence` |

Delete the remaining files at `internal/cs/*.go` and `internal/registry`. Update `cmd/chat/cs.go`.

**Interfaces:**
- Produces:
  - `session.NewRetryBudget(ratio, max float64) *RetryBudget` with `Deposit()` and `Withdraw() bool`.
  - `session.NewBucket(rate float64, burst int, now func() time.Time) *Bucket` with `Take() (bool, time.Duration)`.
  - `session.NewCoreOrder(cores []string) *CoreOrder` with `Next() []string`. It reproduces the rotation the current `call` uses; read `cs.go:512-566`.
  - `session.Cursors`, with the coalescing state and capacity, used by the TCP adapter.

  The exported names are the private ones capitalized. The bodies don't change.
- `tcp.Config` replaces `cs.Config`. It holds `Node`, `MaxConns`, `MediaURL`, `SendRate`, `SendBurst`, `AuthSecret`, a `Core *corehttp.Client` and a `Presence`/`Subscriber` from `cs/adapters/redis`. There is no `*redis.Client` in `tcp.Config`; `cmd` builds the Redis adapters.

- [x] **Step 1: Write the failing fixture test `TestTCPAdapterHasNoSDK`.** It asserts that `internal/cs/adapters/tcp` doesn't import `go-redis`. Then move all 16 cs test files by name to the package that owns the code under test. The v1/v2/v3 compatibility tests, the `ERROR.ref` tests and the single-writer tests go to `tcp`. The retry and rate tests go to `session`.
- [ ] **Step 2: Split the code** as in the table. `go build ./...`.
- [ ] **Step 3: Run the tests.** `go test -p 1 -race -count=1 ./internal/cs/... ./cmd/chat`. This includes `drain_test.go` and the TLS round-trip and untrusted-server tests. Expected: PASS.
- [ ] **Step 4: Gate and commit.** `scripts/ca-gate.sh R8 ./internal/cs/... ./internal/contract/... ./cmd/chat`, then `--full R8`. Remove the code-112 rows. Commit: `refactor: isolate CS adapters and session policies`. **Milestone: request a review.**

**Executed (R8, details in `docs/qa/units-layout/R8.md`):** the code split and the test moves are done and the new packages build, but Steps 2 (`go build ./...`), 3 and 4 were not run: the cloud box had no Go 1.26.10 and no Postgres-backed dependencies, so they are left unticked for the Mac run. Deviations: the `Presence`/`Subscriber` ports live in `tcp/ports.go` with a callback-style `Subscribe`; `corehttp.Call` takes `user, device`; the two retry tests that drive HTTP are in `corehttp`, not `session`.

### Task R9a: Client state and crypto (code 113)

**Files:**
- Create `internal/client/application/{state.go,records.go,ports.go}`.
  - `records.go` holds `PendingMessage` (all fields of `proto.SendMsg`, with `Attachment *chat.Attachment`) and `StateSnapshot{ Cursors map[int64]int64; Outbox []PendingMessage; DevSeqs map[int64]int64; Inc string }`.
  - `state.go` holds `State` with `Verdict`, `Cursor`, `Apply`, `SkipTo`, `Enqueue`, `Pending`, `Renumber`, `Ack`, `Head`, `Find`, `PendingConvs`, `startIncarnation`, `Save` and `SaveLazy`. It works on `PendingMessage` and persists through `StateStore`.
- Create `internal/client/adapters/filesystem/state.go`. It holds the private JSON DTO (reusing `proto.SendMsg` as the codec so the bytes are identical), `saveDurably`, `saveAtomic` and `writeSynced`, which are moved as is, with both fsyncs for Save and none for SaveLazy.
- `git mv internal/e2ee internal/client/adapters/e2ee`, keeping package `e2ee`.
- Move `cli/crypto.go` to `internal/client/adapters/cryptosession/session.go` (package `cryptosession`; `Crypto` keeps its name). `Open` takes a `chat.Message`; map it inside the adapter.
- Create `internal/client/adapters/http/upload.go` from `cli/upload.go`.
- `cli` keeps compiling through delegating wrappers until R9b.

**Interfaces:**
- Produces:
  ```go
  type StateStore interface{ Load() (StateSnapshot, error); Save(StateSnapshot) error; SaveLazy(StateSnapshot) error }
  type Crypto interface{
      WasE2EE(conv int64) bool
      IsE2EE(ctx context.Context, conv int64) (bool, error)
      Mode(ctx context.Context, conv int64) (since int64, on bool, err error)
      Enable(ctx context.Context, conv int64) (int64, error)
      Seal(ctx context.Context, conv int64, plaintext []byte) ([]byte, error)
      Open(ctx context.Context, m chat.Message) ([]byte, error)
      FetchMail(ctx context.Context) error
      SafetyNumber(ctx context.Context, peer string) (string, bool, error)
      Pin(ctx context.Context, peer string) error
      Close()
  }
  func LoadState(s StateStore) (*State, error) // missing file → empty snapshot, then the existing fresh-incarnation and legacy-outbox upgrade
  func NewFileStateStore(path string) *filesystem.StateStore
  ```

- [ ] **Step 1: Capture independent legacy golden files before changing `cli.State`.** Run the untouched legacy Load/Save implementation on both the existing-incarnation fixture and a legacy fixture with no incarnation and pending messages. Save the exact resulting bytes as permanent golden fixtures. For the legacy upgrade, replace only the freshly generated incarnation consistently in the saved output with a fixed valid UUID, and in the new test normalize the generated incarnation in the same way; separately assert that it is fresh and consistently propagated to all upgraded pending messages. Record how the goldens were generated. Write `TestClientStateFileRoundTrip` in `client/adapters/filesystem` to compare output against those static bytes, never against the delegating `cli.State.Save` wrapper. Cover pending order, `dev_seqs`, `inc`, nil versus empty `sealed`, and file mode `0o600` (`state.go:252,274`). Keep both goldens and the test after R9b removes `cli`.
- [ ] **Step 2: Write `TestAmbiguousAckRetryReusesCiphertext`** in `client/application`. Enqueue a sealed message, save, reload through `LoadState`, and assert `Head(conv)` has identical `Sealed` bytes and the same `ClientMsgID`.
- [ ] **Step 3: Implement it.** Move these tests: the `cli` state tests (`SaveLazy`/fsync, concurrent save, legacy incarnation), the crypto tests, the upload-resume tests, and all `internal/e2ee` tests.
- [ ] **Step 4: Check the tests.** `go test -p 1 -race -count=1 ./internal/client/... ./internal/cli`. Expected: PASS.
- [ ] **Step 5: Gate and commit.** `scripts/ca-gate.sh R9a ./internal/client/... ./internal/cli ./internal/load ./internal/sim ./cmd/chat`. Commit: `refactor: separate client state and crypto from the CLI`.

**Executed (R9a, details in `docs/qa/units-layout/R9a.md`):** the code split, the goldens and the test moves are done; the client packages build and the application, filesystem and e2ee tests pass in the cloud box. The gate and the Postgres-backed tests were not run (no Go 1.26.10, no databases), so Step 5 stays unticked for the Mac run. Deviations: `NewFileStateStore` is in `client/adapters/filesystem` (an application package cannot import an adapter); `Open` needed no mapping inside the adapter; `Client.crypto` became the `application.Crypto` interface so the dead-directory test uses a fake.

### Task R9b: Client engine, TCP adapter and terminal (code 114)

This mirrors the frontend's `chat/application/engine.ts` (semantic events in, commands out) and `chat/adapters/server/engine.ts` (wire translation).

**Files:**
- Create `internal/client/application/engine.go`. It holds the `Client` logic from `cli/cli.go`: `flight`, `resetFlight`, `onSendFailed`, `goBack`, `finish`, `pump`, `pumpAll`, `scheduleDelivered`, `stopDelivered`, `accept`, `noteSeen`, `requestSync`, `onSyncResult`, `onSyncFailed`, `send`, `sendBatch`, plus `Backoff`, `MaxSendRetries`, `DefaultWindow` and `DeliveredEvery`.
- Create `internal/client/application/seal.go`, holding `sealIfE2EE`, `sendText` and `flagPlaintext`/`openSealed` decisions.
- Create `internal/client/adapters/tcp/{conn.go,frames.go}`. `conn.go` holds `connectLoop`, `session`, `pingLoop`, `setConn`, `write` and `dialOrder` (it uses `platform/ring`). `frames.go` holds `onFrame`, which translates frames into engine events, and translates commands into frames.
- Create `internal/client/adapters/terminal/{repl.go,render.go,lag.go}`. These hold `readStdin`, `command`, `render`, `describe`, `printReceipt`, `printf` and `lagWriter`.
- Modify `cmd/chat/cli.go` to compose the engine, the TCP adapter, the terminal, `StateStore`, cryptosession and upload. Update all remaining consumers, including production imports in `internal/load` and `internal/sim` and their tests and `internal/cs` tests, to the migrated client APIs before deleting `internal/cli`. R10 subsequently moves those tools without relying on the deleted bridge.

**Interfaces:**
- Produces:
  ```go
  type Event interface{ isEvent() }
  type Accepted     struct{ ClientMsgID, ServerMsgID string; ConvID, Seq, TS int64 }
  type Delivered    struct{ Message chat.Message }
  type SendFailed   struct{ Ref, Code string; Expect int64 }
  type SyncResult   struct{ ConvID, FromSeq int64; Messages []chat.Message; More bool; Receipts []chat.ReceiptState }
  type SyncFailed   struct{ Code string; ConvID int64 }
  type ReceiptEvent struct{ Receipt chat.ReceiptState }
  type Connected    struct{}
  type Disconnected struct{}
  type Commands interface{
      Send(m PendingMessage) error
      SendBatch(conv int64, ms []PendingMessage) error
      Sync(conv, from int64) error
      Delivered(conv, upTo int64) error
      Read(conv, upTo int64) error
  }
  type Output interface{ Printf(format string, args ...any); Message(m chat.Message, text string); Receipt(rc chat.ReceiptState) }
  func NewEngine(st *State, cmds Commands, out Output, crypto Crypto /* nil = no E2EE */, opt EngineOptions) *Engine
  func (e *Engine) Handle(ev Event)
  func (e *Engine) SendText(conv int64, text string)
  func (e *Engine) SendFile(conv int64, att chat.Attachment, caption string)
  ```
  **Derive the exact event fields from what `onFrame` reads today** (`cli.go:306-388`). Add a field only if `onFrame` uses it.
- `EngineOptions` copies the fields of `cli.Options` that the logic reads: `Window`, `User`, `Device` and `Quiet` (check which ones exist).

- [ ] **Step 1: Write the failing engine tests with a fake `Commands`.**
  - `TestEngineRetriesOutOfOrderFromExpect`: `SendFailed{Code: "out_of_order", Expect: 3}` renumbers from 3 and resends.
  - `TestEnginePumpsWithinWindow`: no more than `DefaultWindow` (8) are in flight per conversation.
  - `TestEngineDoesNotSendBeforeDurableEnqueue`: the fake `StateStore.Save` blocks, and no `Send` happens until it returns.
- [ ] **Step 2: Move the `cli` tests** to `application`, `tcp` or `terminal` by the code they exercise. Liveness, recall and sync tests usually go to `application`; frame-level tests go to `tcp`.
- [ ] **Step 3: Implement it, rewire `cmd/chat/cli.go`, and delete `internal/cli`.** `go test -p 1 -race -count=1 ./internal/client/... ./cmd/chat`. Expected: PASS.
- [ ] **Step 4: Gate and commit.** `scripts/ca-gate.sh R9b ./internal/client/... ./internal/load ./internal/sim ./cmd/chat`. Remove the code-113 and code-114 rows. Commit: `refactor: split the client into engine, TCP and terminal adapters`.

**Executed (R9b, details in `docs/qa/units-layout/R9b.md`):** engine, events, TCP adapter, terminal and the composition root are done and `internal/cli` is deleted; the client unit tests and the 17 end-to-end tests pass in the cloud box against the scripted CS. The gate and the Postgres-backed tests were not run, so Step 4 stays unticked for the Mac run. Deviations: the composition is `cmd/chat/clientwire` (not `cmd/chat/cli.go`); `lagWriter` is in `tcp`; `Commands` has `Inbox`; events gained `InboxResult` and a few fields; file upload orchestration is `terminal/files.go`.

### Task R10: Tools (code 115)

**Files:**
- `git mv internal/load internal/tools/load` and `git mv internal/sim internal/tools/sim`. They stay flat packages.
- Replace their references to `cli.` with `appclient` and client adapter calls. Tools may import only `client/...`, `platform`, `contract` and `domain`.
- `load` and `sim` import `pgx` today, which is allowed for tools because they aren't application code. Keep it.

- [ ] **Step 1: Write the test `TestReportJSONStable`.** Marshal a `load.Report` and a `sim.Report` built from fixed values, and compare them with `docs/qa/fixtures/clean-architecture/load-baseline.json`. If the shapes differ, compare against a golden file you create from the **legacy** package at R9b's commit, in the same commit.
- [ ] **Step 2: Move the packages and fix the imports.** `go test -p 1 -race -count=1 ./internal/tools/... ./cmd/chat`. Expected: PASS.
- [ ] **Step 3: Run the healthy load scenario** from `docs/qa/fixtures/clean-architecture/load-settings.json`, with exactly the same command as in `docs/qa/clean-architecture-baseline.md`. Record the ACK, delivery and error counts and p50/p95/p99 next to the baseline in the PR body. Investigate any difference that isn't explained.
- [ ] **Step 4: Gate and commit.** `scripts/ca-gate.sh R10 ./internal/tools/... ./cmd/chat`. Remove the code-115 rows. Commit: `refactor: move load and simulation tools`.

**Executed (R10, details in `docs/qa/units-layout/R10.md`):** `load` and `sim` moved to `internal/tools/{load,sim}`, the last five allowance rows are gone and both allowance files are `[]`. `TestReportJSONStable` exists in both packages (load against `load-baseline.json`, sim against a new `sim-report.golden.json`). Nothing of `load`/`sim` could be compiled with their real dependencies or tested here, the gate was not run and Step 3 (the healthy load scenario) was not run; those stay for the Mac. Deviation: `sim` only imported `load` for `SampleMachine`, and tools may not import tools, so the sampler moved to `internal/platform/machine`.

### Task R11: Closure, docs and the final gate (code 116, milestone)

**Files:**
- `internal/architecture/legacy.json` and the ceiling must be `[]`. Delete the `legacyBridge` and legacy branches from `permitted` and `serverCryptoViolations`. Add `TestNoLegacyPackagesRemain`, which asserts that `classify` returns `legacy` for no production package.
- Create `backend/docs/architecture.md` in the frontend format: a Mermaid diagram, a capability table (capability, policy and ports, adapters and composition), a "Folder layout by layer" tree, the dependency rules, and a list of known exceptions (none).
- Update `README.md`, `docs/ONBOARDING.md`, `CLAUDE.md`, `AGENTS.md`, `.claude/skills/chat-backend/SKILL.md`, `.agents/skills/chat-backend/SKILL.md` and `docs/codegraph.md` (paths only), and any script or workflow that has a stale `internal/` path (`grep -rn 'internal/\(router\|store\|sequencer\|fanout\|relay\|inbox\|registry\|members\|media\|keys\|auth\|tlsx\|e2ee\|cli\|load\|sim\|breaker\|ring\|httpx\|metrics\|trace\|adapter\)\b' --include='*.md' --include='*.sh' --include='*.yml' .`). Historical milestone specs get a one-line "code moved, see docs/architecture.md" note, not a rewrite.
- Create `docs/qa/clean-architecture-results.md` following `docs/agent-output.md`.

- [ ] **Step 1: Check the allowances are empty.** `test "$(cat internal/architecture/legacy.json)" = "[]"`, then run the architecture tests. Expected: PASS.
- [ ] **Step 2: Write the docs.** Run the stale-path grep above. Expected: no output, apart from historical specs that carry the note.
- [ ] **Step 3: Run the final gates:** `scripts/ca-gate.sh --full R11`, `scripts/qa.sh gate` and `git diff --check`. Expected: all pass, with zero skips and no missing test names.
- [ ] **Step 4: Run the DeskFlow transport check.** Set `DESKFLOW_DIR` to the real DeskFlow checkout and run `pnpm test:transport` there, with the documented isolated backend. Do not modify DeskFlow. Record the result.
- [ ] **Step 5: Commit:** `docs: finalize the backend unit layout and verification evidence`. **Milestone: final whole-branch review.**

**Executed (R11, details in `docs/qa/units-layout/R11.md`; overall status in `docs/qa/clean-architecture-results.md`):** the legacy machinery is gone from the architecture test and `TestNoLegacyPackagesRemain` exists; `docs/architecture.md`, the results file and the path updates are written. Steps 3 and 4 (the final gates, `scripts/qa.sh gate`, `git diff --check`, the DeskFlow transport check) were **not run**; they stay unticked for the Mac. Two legacy-named tests keep their names but changed meaning (see `R11.md`).

## Plan self-review

- **Spec coverage:** every disposition row has a task. Domain pruning is R0. Platform and headers are R1. Store, sequencer, router, members and leases are R2 to R4. Fanout, relay, inbox and presence are R5. Media is R6. Keys, auth wiring and audit are R7. cs and registry are R8. cli and e2ee are R9. load and sim are R10. Docs and closure are R11. Each invariant has an existing or new test in the task that touches it.
- **Type consistency:** `SendCommand`/`SendResult` (R3a) are used by `Forwarder` (R3a) and the HTTP adapter (R3d). `chat.ReceiptState` (R3b) is used by R3c, R5 and R9b. `conversation.Owner` (R3a) is used by R4. `appdelivery.Session` (R5) is not shared with `contract/presence.Session`; the Redis adapter maps between them.
- **Proportion:** this plan gives signatures, move maps and test names. Bodies are moved code, not rewritten code. Where the plan says "derive from source" (R4 LeaseBackend, R5 batching, R6a Blobs, R9b events), the executor reads the cited lines and must record any change to a listed signature in the commit body.

## Execution notes for the Sonnet executor

1. Work from a fresh worktree on `refactor/backend-units-plan` (or later, the previous `R*` branch). Read the two specs, this plan, `CLAUDE.md` and `docs/agent-output.md`.
2. Work on one task at a time, in order. Do not start the next task until `G` (and `F` where required) prints OK **and** the output is pasted into the PR body.
3. **Stop and ask** if any of these happens:
   - an existing test has to change its assertions
   - a listed signature doesn't fit the source
   - SQL, lock order or a Redis round trip would change
   - a skip appears that the environment can't fix
   - a teaching comment would have to be deleted
4. Never weaken `permitted`, add `legacy.json` rows, or use `t.Skip` to get a gate green.
