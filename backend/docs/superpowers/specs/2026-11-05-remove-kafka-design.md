# Remove Kafka from the backend (before continuing Clean Architecture)

> **Code moved.** The `internal/...` paths below name the layout at the time this was written. The packages now live in the unit layout (`core`, `cs`, `client`, `tools`, `domain`, `contract`, `platform`); see [`docs/architecture.md`](../../architecture.md) for the current map.

Date: 2026-11-05
Status: Draft for user review. Design approved in conversation on 2026-11-05; this written spec has not been reviewed yet, and no implementation plan exists yet.
Repository: backend
Branch: `refactor/backend-ca-03b-remove-kafka`
Base: `refactor/backend-ca-03-atomic-append` (`1894ab2`)
Amends: [Whole-backend Clean Architecture design](2026-11-04-backend-clean-architecture-design.md) and its [implementation plan](../plans/2026-11-04-backend-clean-architecture.md)

## Intent and agreed direction

What the user said:

- Refactor the backend into Clean Architecture and remove what is redundant.
- Kafka is not needed in this version; remove it to keep the source simple.
- Redis stays. Confirmed answer: keep Redis exactly as it is today (inbox sorted sets, sessions, leases and epochs, pub/sub). No Redis Streams, no new Redis features.
- The frontend and its e2e tests must still work, checked against the latest `refactor/frontend-architecture-*` branch.

Assumptions the user approved with the design: the `chat stats` role is dropped (its only input was Kafka); Kafka is removed first, as a new Task K0, before the Clean Architecture migration continues.

Success: one delivery path (direct), no Kafka code, tests, infrastructure, flags, metrics or documentation of live Kafka behavior, no change visible to clients or the frontend, and a shorter, simpler migration plan.

## Evidence (current state on `ca-03`)

- Kafka-specific source: `internal/bus` 1,384 lines (+1,596 test), `internal/stats` 376 (+273), `cmd/chat/kafka.go` 216, `cmd/chat/poison.go` 69. Task 2 added `internal/adapter/kafka` (35 + 40 test) and `internal/domain/stats` (114 + 79 test), which exist only for Kafka and stats.
- Real code coupling outside those packages: `cmd/chat/{core,main}.go`, `router` (`Waker`, `Config.Bus`, `deliver`), `store` (`OutboxPartition`, `DeleteOutbox`, `OutboxKey`), `sequencer` (`Leases.Mode`, `Peer.Mode`, the mixed-mode check in `Claim`), `metrics` (`pump_retries`, `delivery_retries`), `testenv.Kafka`. Mentions in `cs`, `members`, `relay`, `ring` and parts of `store` are comments.
- Nothing outside `cmd/chat/kafka.go` imports `internal/bus` or `internal/stats`, and `slo.go`, `sim` and `load` do not use them, so removal does not reach other roles.
- Direct mode (fast fanout, Postgres outbox, 100ms sweeper) is already the default and what `run.sh` and the frontend use.
- The last full run (Task 3 handoff) was 486 passed and 32 skipped; most skips are Kafka tests, so that code is the least-verified part of the migration.
- Infrastructure: 3 brokers + kafka-ui in `docker-compose.yml`, a Kafka service in `.github/workflows/gate.yml`, Kafka setup in `scripts/{e2e,qa,demo}.sh`, `backend/e2e/kafka_test.go`, and `franz-go` dependencies in `go.mod`.
- Frontend: no `src` code touches Kafka. Only `tests/live/docker-compose.override.yml`, `scripts/test-live.sh` and `docs/verification-live.md` do.

## Goals and non-goals

Goals: remove Kafka and everything that exists only for it; leave direct mode behavior unchanged; keep every remaining test meaningful; update the migration spec and plan so no later task mentions Kafka.

Non-goals: Redis Streams or any replacement log; rebuilding the stats counter; schema changes (the outbox `partition` column and `partition_epoch` table stay: leases and epoch fencing still use `conv_id % 16`); changing the wire protocol, client file formats, HTTP/TCP behavior or direct-mode delivery semantics; touching frontend `src`.

Failure conditions: any direct-mode behavior change; a build that leaves dead Kafka helpers behind; weakening a surviving test to make it pass; an unrecorded drop in coverage.

## Approaches considered

| Approach | Result | Decision |
| --- | --- | --- |
| Remove Kafka first (Task K0), then continue Tasks 3 to 14 | Migration never moves Kafka code; router, delivery and lease tasks lose their mode switches | Selected |
| Continue Tasks 3 to 6, remove Kafka last | Kafka code is migrated into new layers and then deleted; two delivery modes stay alive through every phase | Rejected: wasted work |

## Design

### 1. Delete

| Item | Notes |
| --- | --- |
| `internal/bus/` (all files and tests) | Pumps, producer, consumer, delivery, replay, redrive, topics, reads |
| `internal/stats/` and the `chat stats` role | Counter existed only to consume Kafka |
| `cmd/chat/kafka.go`, `poison.go` and their tests | `kafka` and `stats` roles, `kafkaFlags`, DLQ and poison tooling |
| `internal/adapter/kafka/`, `internal/domain/stats/` | Added by Task 2; no remaining consumer |
| `store.OutboxPartition`, `DeleteOutbox`, `OutboxKey` and their tests in `outbox_part_test.go` | Direct mode completes rows through `NewOutboxBatcher` |
| `router.Waker`, `Config.Bus` | `deliver` becomes `startFanout` |
| `Leases.Mode`, `Peer.Mode`, mixed-mode check in `Claim`, `TestClaimRefusesMixedMode` | One mode, nothing to mix |
| `validateCoreFlags` and `TestValidateCoreFlags` | Only `--chaos-skip-fanout` remains and is always valid |
| Flags `--bus`, `--chaos-crash-after-publish`, Kafka flags; env `CHAT_KAFKA`; `/readyz` Kafka check | |
| `metrics.PumpRetries`, `DeliveryRetries` | |
| `testenv.Kafka` | |
| `backend/e2e/kafka_test.go`; Kafka branches in `e2e/harness_test.go` | Harness keeps its direct topology |
| Kafka entries in `internal/architecture/legacy.json` (all `internal/bus` rows, task 7) | Allowance list shrinks; it must not grow |
| `franz-go`, `kadm`, `kmsg` and their now-unused indirect dependencies | `go mod tidy`; no dependency is added |

### 2. Edit (surviving code)

- `cmd/chat/core.go`: direct path only. `startBackground` drops its mode, pumps and Kafka parameters and returns no Kafka readiness check; the outbox batcher and sweeper are always started. Reword the `SkipNotify` comment.
- `cmd/chat/main.go`: remove `kafka` and `stats` from the usage string and role switch.
- `internal/router/router.go`: delete the `Bus` branch in `deliver`; keep duplicate-SEND fanout and detached delivery context exactly as today.
- `internal/sequencer/peers.go`: `Peer.member()` writes `node|addr`. `parsePeer` accepts two fields, and also three (ignoring the third) so an entry written by an older build does not make a restarting core fail with "bad peer" until its TTL expires.
- `cmd/chat/main_roles_test.go`, `qa_script_test.go`, `internal/sequencer/claim_test.go`, `e2e/direct_test.go` (`TestStartupGuards`): drop the Kafka and mixed-mode assertions; keep duplicate-core-name and the other guards.
- Comments that describe live Kafka behavior are removed. Comments that explain Kafka as a design comparison in the artifact (for example the `relay` package header) stay.

### 3. Keep unchanged

Direct delivery (fast fanout, outbox sweeper, `DoneOutbox` batching); Redis (inbox, sessions, leases and epochs, pub/sub); etcd lease backend; Postgres schema and `migrations/001_init.sql`; `domain/conversation.PartitionOf` and `Partitions = 16`; every route, frame, error semantics and client file format.

### 4. Behavior changes (the only ones)

- Roles `kafka` and `stats` no longer exist.
- Flags `--bus`, `--chaos-crash-after-publish`, `--kafka` and `--topic-prefix` and env `CHAT_KAFKA` no longer exist; passing them is a flag error.
- `/debug/vars` loses `pump_retries` and `delivery_retries`; `/readyz` has no Kafka check.
- Redis peer directory entries change from `node|addr|mode` to `node|addr`. Old three-field entries are tolerated and expire.
- Compose has no `kafka` profile; `scripts/demo.sh` loses `--bus=kafka`, `broker` and `chaos-publish`.

### 5. Effect on the Clean Architecture spec and plan

Amended in the same change set (fix text, do not append notes):

- Spec target layout: remove `adapter/kafka`, `infrastructure/kafka`, `domain/stats`, `application/stats`, and the pump/consumer/replay pieces of `application/delivery`. Remove the `bus` and `stats` rows from the package disposition table, the Kafka paragraph in "Delivery, Kafka, and stats", and Kafka from the dependency rules and tech stack.
- Plan: Task 7 is deleted and later tasks keep their numbers 8 to 14 (no renumbering, to keep references stable; Task 7 is recorded as "removed by K0"). Task 2 loses the stats and Kafka mapper bullets (already delivered, removed by K0). Task 6 becomes direct delivery only. Tasks 11 and 13 drop the `stats`, `kafka` and poison commands. Task 14 gate and docs drop Kafka. Review-focus case 3 keeps only the saga part. Global constraints drop "preserve Kafka records".
- Task 1 evidence is historical and is not rewritten. The role inventory fixture loses `kafka` and `stats` as a deliberate, recorded contract change.
- Milestone docs `2026-10-04-zl-m5-kafka-design.md` and `2026-10-05-zl-m5-kafka.md` get a one-line "superseded" banner; their text stays as history.

### 6. Documentation, CI and scripts

README (55 Kafka mentions), CLAUDE.md, `docs/ONBOARDING.md`, `.claude/skills/chat-backend/SKILL.md` and `references/verification.md`, `docker-compose.yml`, `.github/workflows/gate.yml`, `scripts/{demo,e2e,qa}.sh`. The README's "Switching modes" material is removed, not rewritten.

### 7. Frontend follow-up (separate branch and PR, no `src` change)

On a new branch from the latest frontend branch: remove the brokers and kafka-ui from `tests/live/docker-compose.override.yml`; remove the `CHAT_KAFKA` export, `--profile kafka`, the `CHAT_LIVE_BUS=kafka` path and `kafka init` from `scripts/test-live.sh`; drop the Kafka row from `docs/verification-live.md`. This lands independently of the backend change.

## Verification

1. Baseline before any deletion, on `ca-03`, direct mode: `go vet ./...`, `go build -o bin/chat ./cmd/chat`, `go test -p 1 -race -json ./...` with `CHAT_TEST_DB=chat_ca_verify` and `CHAT_TEST_REDIS_DB=12` (never the demo DB `chat` or Redis DB 0), the direct and DeskFlow suites in `backend/e2e`. Record counts, skips and versions in `docs/qa/kafka-removal-results.md` using `docs/agent-output.md`.
2. After K0, repeat the same commands. Expected differences: the Kafka tests are gone and every Kafka skip disappears. Any other change in pass count or any new skip is investigated, not dismissed. Remaining skips (replica, etcd) are listed as unresolved coverage.
3. `go mod tidy` leaves no franz-go entries; `grep -ri kafka` over code, scripts, compose and CI finds only the intentional historical documents; `TestLegacyAllowanceCannotGrow` and the other architecture tests pass.
4. Frontend e2e against the latest frontend branch, pinned by commit SHA at run time (it is moving: `refactor/frontend-architecture-16-layer-docs` at the time of writing): `./run.sh up`, then `web-chat.spec.ts` with `DESKFLOW_WEB_E2E_SERVER=localhost:7001`, then the Electron specs. This session cannot start Docker or a display, so these run on the user's Mac (or the web path in a cloud sandbox with Postgres and Redis if the user prefers); results are recorded with what did and did not run.
5. Review-focus cases that still apply (commit-then-lost-reply retry, owner change in flight, shutdown drain) are covered by the existing direct-mode tests that survive.

## Delivery and rollback

K0 is four commits on the branch: (A) baseline evidence document; (B) Kafka code and tests removed, build green; (C) compose, scripts, CI and dependencies; (D) documentation and the amendments in section 5. The frontend follow-up is a separate PR. Rollback is `git revert` of the K0 commits: no schema or data change is involved, and broker data is external and disposable.

## Acceptance

- No Kafka source, dependency, flag, role, metric, compose service or CI service remains outside the historical documents.
- Baseline and post-removal runs are recorded; the only differences are the deleted Kafka tests.
- Direct-mode demo (`./run.sh up`) and the frontend `web-chat` spec pass against the real backend, with evidence.
- The Clean Architecture spec and plan contain no remaining Kafka work, and Task 7 is recorded as removed.
- The `chat stats` removal and the other section 4 changes are listed in the final report.

## Decisions to confirm in review

1. Task numbers 8 to 14 stay unchanged and Task 7 is marked removed, rather than renumbering.
2. Old three-field peer entries are tolerated by `parsePeer` instead of requiring all cores to be stopped before upgrade.
3. Kafka-era milestone documents are kept with a "superseded" banner rather than deleted.
4. The frontend `tests/live` cleanup is a separate PR.
