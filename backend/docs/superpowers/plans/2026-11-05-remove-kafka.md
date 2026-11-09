# Remove Kafka Implementation Plan

> **Code moved.** The `internal/...` paths below name the layout at the time this was written. The packages now live in the unit layout (`core`, `cs`, `client`, `tools`, `domain`, `contract`, `platform`); see [`docs/architecture.md`](../../architecture.md) for the current map.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Delete Kafka and everything that exists only for it, leaving direct-mode delivery as the single path with no client-visible change.

**Architecture:** One short-lived branch of four backend commits (baseline, code removal, infrastructure, docs) plus a separate frontend test-script PR. Behavior-changing edits are test-first; pure deletions are guarded by an architecture test that fails until the last Kafka import is gone.

**Tech Stack:** Go 1.26.10 module (pgx, go-redis), Postgres, Redis, shell scripts, Docker Compose, GitHub Actions. No dependency is added.

**Spec:** [Remove Kafka design](../specs/2026-11-05-remove-kafka-design.md). Amends the [Clean Architecture spec](../specs/2026-11-04-backend-clean-architecture-design.md) and [plan](2026-11-04-backend-clean-architecture.md).

**Status:** Spec approved by the user on 2026-11-05. Execution method not yet chosen. Branch `refactor/backend-ca-03b-remove-kafka` (base `1894ab2`, spec commit `cde9466`).

## Global Constraints

- No new runtime dependency; `go mod tidy` may only remove entries.
- No schema change: `migrations/001_init.sql` untouched; the outbox `partition` column, `partition_epoch` table, `conv_id % 16` and `domain/conversation.PartitionOf` stay.
- Direct-mode behavior, routes, frames, error semantics and client file formats do not change. Redis usage does not change.
- Test databases only: `CHAT_TEST_DB=chat_ca_verify`, `CHAT_TEST_REDIS_DB=12`; never the demo database `chat` or Redis DB 0. Run packages serially with `-p 1`.
- Verification environment (from the Task 3 handoff): `CHAT_PG=postgres://chat:chat@localhost:55432/chat`, `CHAT_REDIS=localhost:56379`, Go 1.26.10. Go and Docker steps run on the user's Mac; the cloud shell has neither.
- Every commit message ends with these trailers: `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_016FQCbif7EEuVF3PRoqjFJv`.
- No push, merge or deployment. Do not touch the demo database or run chaos drills.
- Comments that explain Kafka as a design comparison (for example the `internal/relay` package header) stay; comments describing live Kafka behavior go.
- A missing mandatory run is reported as not run, never as passed.

## Review Focus

1. A core restarting while Redis still holds an old `node|addr|mode` peer entry must not fail with "bad peer" (Task 2).
2. A retried SEND whose first reply was lost (duplicate) must still start fanout in direct mode after `deliver` is simplified (Task 3).
3. A removed flag (`--bus`, `--kafka`, `--topic-prefix`, `--chaos-crash-after-publish`) must fail loudly, not be silently ignored (Task 3).
4. Outbox rows left behind by a former Kafka-mode core (`attempts` > 0) must be delivered by the direct sweeper after the upgrade (Task 3).
5. `scripts/demo.sh up|status|down` and `./run.sh` must work with no `kafka` compose profile and no `$RUN/bus` file (Task 4).

---

## Task 1: Record the direct-mode baseline (commit A)

**Files:** Create `docs/qa/kafka-removal-results.md`.

**Interfaces:** Produces the baseline counts and the passing-test name list that Task 6 compares against. Record the name list as a file path in the document (scratch JSON outside the repo, for example `/private/tmp/k0-baseline.json`).

- [ ] **Step 1:** On branch `refactor/backend-ca-03b-remove-kafka`, confirm `git status --short` is empty and `git log -1` is the spec commit or later.
- [ ] **Step 2:** From `backend/`, run `go vet ./...` and `go build -o bin/chat ./cmd/chat`. Expected: exit 0.
- [ ] **Step 3:** Run `go test -p 1 -race -json ./... -count=1 > /private/tmp/k0-baseline.json` with the test env vars above. Expected: exit 0; record passed, failed and skipped counts and the skipped test names (the Task 3 handoff recorded 486 passed, 0 failed, 32 skipped).
- [ ] **Step 4:** On the Mac with Docker, run `scripts/e2e.sh --fg` (this starts the `kafka` profile that Task 4 removes) and record the result. If Docker is unavailable, record "not run" with the reason.
- [ ] **Step 5:** Write `docs/qa/kafka-removal-results.md` following `docs/agent-output.md`: branch and commit, Go and service versions, env variable names, a command/result table, the skipped-test list, e2e outcome, and a "Not run" section. Leave a "Post-removal" heading for Task 6.
- [ ] **Step 6:** Commit `docs: record direct-mode baseline before removing Kafka`.

## Task 2: Peer directory without bus mode (part of commit B)

**Files:** Modify `internal/sequencer/peers.go`, `internal/sequencer/lease.go`, `internal/sequencer/claim_test.go`, `cmd/chat/core.go`, `e2e/direct_test.go`.

**Interfaces:**
- Produces: `type Peer struct { Node, Addr string }`; `func (p Peer) member() string` returns `node|addr`; `func parsePeer(s string) (Peer, error)` accepts two fields, and also three (ignoring the third). `Leases.Mode` no longer exists.

- [ ] **Step 1: Write failing tests** in `internal/sequencer/claim_test.go`: `TestPeerMemberHasTwoFields` asserts `Peer{Node: "core-1", Addr: "http://a"}.member() == "core-1|http://a"`; `TestParsePeerAcceptsOldThreeFieldEntry` asserts `parsePeer("core-1|http://a|kafka")` returns `Peer{Node: "core-1", Addr: "http://a"}` and a nil error; `TestParsePeerRejectsMalformedEntries` asserts `parsePeer("core-1")` and `parsePeer("a|b|c|d")` return errors.
- [ ] **Step 2:** Run `go test -p 1 ./internal/sequencer -run 'TestPeerMemberHasTwoFields|TestParsePeerAcceptsOldThreeFieldEntry|TestParsePeerRejectsMalformedEntries' -count=1`. Expected: the first two FAIL (a third `|` field is written and `Mode` is populated).
- [ ] **Step 3:** Remove `Peer.Mode`, `Leases.Mode` (field, doc comment, `Mode: "direct"` in `NewLeases`) and the mixed-mode refusal in `Claim`; update `Claim`'s doc comment to mention only the duplicate-name check. Delete `TestClaimRefusesMixedMode`, and delete the `restarted.Mode = "kafka"` line and its comment from the restart test.
- [ ] **Step 4:** In `cmd/chat/core.go` delete `leases.Mode = *busMode`. In `e2e/direct_test.go` `TestStartupGuards`, delete the `mixed` assertion and update the doc comment ("a duplicate core name, a duplicate CS name and a chaos flag...").
- [ ] **Step 5:** Run `go build ./... && go vet ./internal/sequencer/ ./cmd/chat/ ./e2e/` then `go test -p 1 -race ./internal/sequencer ./cmd/chat -count=1`. Expected: PASS.
- [ ] **Step 6:** Commit `refactor: drop bus mode from the peer directory`.

## Task 3: Remove Kafka code, roles, flags and tests (commit B)

**Files:**
- Delete: `internal/bus/`, `internal/stats/`, `internal/adapter/kafka/`, `internal/domain/stats/`, `cmd/chat/{kafka,kafka_test,poison,poison_test}.go`, `internal/router/kafka_test.go`, `e2e/kafka_test.go`.
- Modify: `cmd/chat/{core,main,main_test,main_roles_test,testutil_test}.go`, `internal/router/{router.go,receipt_test.go,router_test.go}`, `internal/store/{store.go,outbox_part_test.go}`, `internal/metrics/metrics.go`, `internal/testenv/testenv.go`, `internal/relay/relay_test.go`, `internal/architecture/{dependencies_test.go,legacy.json,testdata/legacy-ceiling.json}`, `e2e/{harness_test.go,direct_test.go,deskflow_test.go}`, and comments in `internal/{cs,members,ring,store,router}`.

**Interfaces:**
- Produces: `startBackground(ctx context.Context, st *store.Store, mem *members.Cache, fan *fanout.Fanout, seq *sequencer.Sequencer) *sync.WaitGroup` (no mode, pumps or readiness check); `router.Config` without `Bus`; `func newCluster(t *testing.T) *cluster` in the e2e harness (no bus argument); roles `migrate core cs cli load sim audit token slo cert`.

- [ ] **Step 1: Write the failing guard** `TestNoKafkaInProductionImports` in `internal/architecture/dependencies_test.go`: using the existing import-graph reader, fail if any production package imports a path with prefix `github.com/twmb/franz-go/` or equals `internal/bus`, `internal/stats`, `internal/adapter/kafka` or `internal/domain/stats`. Run it: expected FAIL listing those packages.
- [ ] **Step 2: Write the new direct-mode tests** (they must pass on the current code before anything is deleted):
  - `TestDuplicateSendStillStartsFanout` in `internal/router/router_test.go`: send the same SEND twice (same `client_msg_id`) through a core with fanout enabled; assert both replies carry the same `ServerMsgID` and `Seq`, and the receiver's pub/sub subscription sees a delivery after the second call as well (follow the core setup used by `TestSweeperDeliversWhenFastPathDies`).
  - `TestRunDeliversRowsLeftByAFormerKafkaCore` in `internal/relay/relay_test.go`: append a message, then `UPDATE outbox SET attempts = 3, next_try = now() - interval '1 minute'`; assert one `SweepOnce` returns 1 delivered and the outbox row is gone.
  - Run both: expected PASS.
- [ ] **Step 3: Move shared test helper.** Move `envelopes` from `internal/router/kafka_test.go` into `internal/router/receipt_test.go` (its only other user) before deleting `kafka_test.go`.
- [ ] **Step 4: Delete** the files listed above. In `internal/architecture/legacy.json` and `testdata/legacy-ceiling.json` remove every row with `"task": 7` (10 and 12 rows).
- [ ] **Step 5: Edit `cmd/chat`.** In `core.go`: remove the `bus` and Kafka imports and flags `--bus`, `--chaos-crash-after-publish` and the Kafka flag set; delete `validateCoreFlags`, `crashAfterPublish`, `exitProcess`, `kafkaReady`; always create the outbox batcher (`completed := store.NewOutboxBatcher(st); defer completed.Close(); cfg.DoneOutbox = completed.Enqueue`); `startBackground` starts eviction, membership listen and the sweeper only; reword the `SkipNotify` comment. In `main.go` remove the `kafka` and `stats` cases and update the usage string. Delete `TestValidateCoreFlags` and `TestCrashAfterPublishExits3`; fix the `testutil_test.go` comment.
- [ ] **Step 6: Edit the libraries.** `router.go`: delete `Waker`, `Config.Bus` and `deliver`; call `rt.startFanout(trace.From(ctx), msg)` at the call site and carry the duplicate-SEND explanation into a comment there. `store.go`: delete `OutboxPartition`, `DeleteOutbox`, `OutboxKey`; in `outbox_part_test.go` delete `TestOutboxPartitionOrder`, `TestOutboxPartitionIgnoresBackoff`, `TestDeleteOutbox` (and the file if nothing else remains; keep `put` if another test uses it). `metrics.go`: delete `PumpRetries` and `DeliveryRetries`. `testenv.go`: delete `Kafka`. Reword live-Kafka comments in `cs`, `members`, `ring`, `store`, `router`.
- [ ] **Step 7: Rewrite the e2e harness.** Remove the Kafka imports, `CHAT_KAFKA` requirement and `brokers`, `bus`/`topics` fields, `dropTopics`, `kafka init`, the `--bus` and `--topic-prefix` arguments, the `stats` process and the `--profile kafka` compose argument; change `newCluster` to `newCluster(t *testing.T)` and update every caller (20 in `direct_test.go`, 1 in `deskflow_test.go`). In `TestStartupGuards` replace the chaos-flag assertion with: starting a core with `--bus direct`, and separately with `--kafka localhost:1`, fails and the output contains `flag provided but not defined: -bus` and `flag provided but not defined: -kafka` respectively; fix its doc comment.
- [ ] **Step 8: Verify.** Run `go build ./... && go vet ./...` (exit 0, which also compiles `e2e`), then `go test -p 1 -race ./internal/architecture ./internal/router ./internal/store ./internal/sequencer ./internal/relay ./internal/metrics ./cmd/chat -count=1`. Expected: PASS, including `TestNoKafkaInProductionImports`, `TestLegacyAllowanceCannotGrow`, and the two new tests. The e2e flag assertion cannot run without Docker; record it as run or not run in Task 6.
- [ ] **Step 9:** Commit `refactor: remove Kafka delivery, stats role and broker tooling`.

## Task 4: Remove Kafka infrastructure, scripts and dependencies (commit C)

**Files:** Modify `docker-compose.yml`, `.github/workflows/gate.yml`, `scripts/demo.sh`, `scripts/e2e.sh`, `scripts/qa.sh`, `go.mod`, `go.sum`, `internal/architecture/dependencies_test.go`.

**Interfaces:** Consumes the Task 3 code (no Kafka imports left). Produces compose services `postgres`, `redis` plus the existing `replica` and `etcd` profiles only.

- [ ] **Step 1: Write the failing test** `TestGoModHasNoKafkaClient` in `internal/architecture/dependencies_test.go`: read `../../go.mod` and fail if it contains `franz-go`. Run `go test ./internal/architecture -run TestGoModHasNoKafkaClient`: expected FAIL.
- [ ] **Step 2: Compose and CI.** In `docker-compose.yml` delete `kafka-1..3`, `kafka-ui`, the `x-kafka-env` and `x-kafka-health` anchors and the Kafka header comment. In `gate.yml` delete the Kafka service, `CHAT_KAFKA` and the Kafka sentence in the header comment.
- [ ] **Step 3: Scripts.** `demo.sh`: remove `--bus=kafka` parsing, the `$RUN/bus` file, the `stats` node, `chaos-publish`, the `broker` subcommand, `kafka status` and `--profile kafka`; keep `up`, `down`, `status`, `logs` and `chaos-skip`. `e2e.sh`: drop the `CHAT_KAFKA` export and the Kafka profile start. `qa.sh`: drop the `CHAT_KAFKA` export and `--profile kafka`; fix the stage descriptions that mention Kafka.
- [ ] **Step 4: Dependencies.** Run `go mod tidy`. Expected: `git diff go.mod | grep '^+[^+]'` prints nothing (only removals: franz-go, kadm, kmsg and indirect modules used only by them).
- [ ] **Step 5: Verify.** `bash -n scripts/demo.sh scripts/e2e.sh scripts/qa.sh`; `docker compose config -q` (Mac); `go build ./... && go vet ./...`; `go test -p 1 ./internal/architecture ./cmd/chat -run 'TestGoModHasNoKafkaClient|TestQADemoStartup' -count=1` (PASS). On the Mac: `scripts/demo.sh up`, `scripts/demo.sh status`, `scripts/demo.sh down` succeed with no kafka profile (Review Focus 5). Then `grep -rniE 'kafka|CHAT_KAFKA|--bus' scripts docker-compose.yml .github go.mod` prints nothing.
- [ ] **Step 6:** Commit `chore: remove Kafka services, scripts and dependencies`.

## Task 5: Documentation and plan amendments (commit D)

**Files:** Modify `README.md`, `CLAUDE.md`, `docs/ONBOARDING.md`, `.claude/skills/chat-backend/SKILL.md`, `.claude/skills/chat-backend/references/verification.md`, `docs/qa/clean-architecture-baseline.md`, `docs/qa/fixtures/clean-architecture/role-route-inventory.json`, `docs/superpowers/specs/2026-10-04-zl-m5-kafka-design.md`, `docs/superpowers/plans/2026-10-05-zl-m5-kafka.md`, `docs/superpowers/specs/2026-11-04-backend-clean-architecture-design.md`, `docs/superpowers/plans/2026-11-04-backend-clean-architecture.md`.

- [ ] **Step 1: Live docs.** `README.md`: delete the sections `## Kafka mode (ZL-M5)`, `### Switching modes` and `### The nine Kafka drills`, then remove the remaining Kafka mentions. `CLAUDE.md`: remove the Kafka lines (path hint, `internal/bus` row, `internal/testenv` wording, compose profile and `CHAT_KAFKA` export, test-prefix sentence) and change "Kafka partitioning follows `conv_id % 16`" to "leases and epoch fencing follow `conv_id % 16`". `docs/ONBOARDING.md`: remove the franz-go sentence, broker ports, the `bus`/`stats` table row, the Kafka delivery sentence and the `bus` ownership entry. Skill files: remove the Kafka path and variable mentions.
- [ ] **Step 2: Historical docs.** Prepend to both M5 documents exactly: `> **Superseded 2026-11-05:** Kafka was removed from the backend; see [2026-11-05-remove-kafka-design.md](2026-11-05-remove-kafka-design.md). This document is kept as history.` (fix the relative link for the plan file). Add one dated note to `clean-architecture-baseline.md` saying its Kafka record and skipped-test sections describe the pre-removal baseline. Remove `kafka` and `stats` from the `roles` array in `role-route-inventory.json`.
- [ ] **Step 3: Amend the Clean Architecture spec and plan** (edit text, do not append notes), per spec section 5: layout and disposition rows, Kafka paragraph, dependency rules and tech stack in the spec; in the plan replace Task 7 with a short "Task 7: Removed by the Kafka removal (see its plan)" stub, drop the stats and Kafka-mapper bullets from Task 2, make Task 6 direct-delivery only, remove the `stats`/`kafka`/poison commands from Tasks 11 and 13, drop Kafka from Task 14, from Review Focus case 3 and from Global Constraints, and link this plan from the plan's Status line.
- [ ] **Step 4: Verify.** `grep -rniE 'kafka|franz' README.md CLAUDE.md docs/ONBOARDING.md .claude` prints nothing; the same grep over the two amended Clean Architecture files prints only the Task 7 stub and the removal notes; every relative link in changed Markdown files resolves (loop over `](` targets with `test -e`); `git diff --check` exits 0.
- [ ] **Step 5:** Commit `docs: remove Kafka from guides and amend the clean architecture plan`.

## Task 6: Post-removal verification and results

**Files:** Modify `docs/qa/kafka-removal-results.md`.

**Interfaces:** Consumes the Task 1 baseline JSON and the Tasks 2 to 5 commits.

- [ ] **Step 1:** Rerun the Task 1 commands (`go vet`, `go build`, `go test -p 1 -race -json ./... -count=1 > /private/tmp/k0-after.json`). Expected: exit 0, no new skips.
- [ ] **Step 2: Compare by name.** Produce sorted lists of passing test names from both JSON files; every name present in the baseline and missing after must belong to a deleted Kafka, stats, outbox-partition or mixed-mode test. Any other missing name fails this task and is investigated.
- [ ] **Step 3:** Run `grep -rliE 'kafka|franz' --include='*' .` from `backend/` (excluding `.git`, `.run`, `bin`) and confirm it lists only the two M5 documents, the amended Clean Architecture files, `docs/qa/` history and this feature's own spec, plan and results.
- [ ] **Step 4: End-to-end on the Mac.** `scripts/e2e.sh --fg` (now direct only, including `TestStartupGuards` and the DeskFlow test); then `./run.sh up` from the repository root and `./run.sh status`. Pin the latest frontend branch by SHA (`git branch --list 'refactor/frontend-architecture-*' --sort=-committerdate | head -1`), run `pnpm exec playwright test tests/e2e/web-chat.spec.ts` with `DESKFLOW_WEB_E2E_SERVER=localhost:7001`, then the Electron specs. Record each as passed, failed or not run.
- [ ] **Step 5:** Fill the "Post-removal" section with counts, the comparison result, versions and a "Not run" list; commit `docs: record Kafka removal results`.

## Task 7: Frontend test scripts without Kafka (separate branch and PR)

**Files:** Modify `frontend/tests/live/docker-compose.override.yml`, `frontend/scripts/test-live.sh`, `frontend/docs/verification-live.md`.

**Interfaces:** Consumes the Task 4 compose file (no `kafka-*` services). Must land with or after the backend change, because the override file would otherwise reference services that no longer exist.

- [ ] **Step 1:** Create branch `chore/frontend-live-tests-without-kafka` from the latest `refactor/frontend-architecture-*` branch.
- [ ] **Step 2:** In the override file delete the `kafka-1..3` and `kafka-ui` services (keep the Redis, replica and etcd overrides). In `test-live.sh` remove `CHAT_KAFKA` from the export line, `--profile kafka` from the `up` and `down` commands, the `CHAT_LIVE_BUS=kafka` path and `kafka init`. In `verification-live.md` remove the Kafka row and add a dated note that the Kafka live run was retired.
- [ ] **Step 3: Verify.** `bash -n frontend/scripts/test-live.sh`; `docker compose -f backend/docker-compose.yml -f frontend/tests/live/docker-compose.override.yml config -q` (Mac, backend at the Task 4 commit); `grep -niE 'kafka' frontend/tests/live frontend/scripts/test-live.sh frontend/docs/verification-live.md` prints nothing except the dated note; `pnpm lint && pnpm typecheck` unchanged (no `src` change).
- [ ] **Step 4:** Commit `test: drop Kafka from the live test scripts`. Do not push; GitHub credentials live on the Mac.

---

## Plan self-review

Spec coverage: delete list (Tasks 2 to 4), edit list (Tasks 2 and 3), keep-unchanged items (Global Constraints), behavior changes (Tasks 2 to 4 and the Task 6 report), Clean Architecture amendments (Task 5), documentation, CI and scripts (Tasks 4 and 5), frontend follow-up (Task 7), verification steps 1 to 5 (Tasks 1 and 6), delivery commits A to D (Tasks 1, 2 and 3, 4, 5), acceptance (Task 6). The four spec decisions are applied: Task 7 stays as a stub with 8 to 14 unchanged, `parsePeer` tolerates old entries, M5 documents get banners, the frontend change is its own PR.

Known limits: the e2e flag assertion (Review Focus 3) and the demo script checks have no red run without Docker; the architecture guard tests carry the red/green for removal. The Electron specs and packaged-app checks are Mac-only.
