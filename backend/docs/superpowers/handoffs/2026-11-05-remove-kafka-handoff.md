# Handoff: remove Kafka, then continue the backend Clean Architecture

> **Code moved.** The `internal/...` paths below name the layout at the time this was written. The packages now live in the unit layout (`core`, `cs`, `client`, `tools`, `domain`, `contract`, `platform`); see [`docs/architecture.md`](../../architecture.md) for the current map.

Date: 2026-11-05. Read this first, then the spec and plan below. Nothing has been implemented yet.

## Goal

Delete Kafka from the Go backend so direct-mode delivery (fast fanout, Postgres outbox, 100ms sweeper) is the only path, then continue the whole-backend Clean Architecture migration. Redis stays exactly as it is (inbox sorted sets, sessions, leases and epochs, pub/sub); no Redis Streams. The frontend and its e2e tests must keep working against the latest `refactor/frontend-architecture-*` branch.

## Where things are

| Item | Location |
| --- | --- |
| Branch | `refactor/backend-ca-03b-remove-kafka`, local only, not pushed |
| Base | `refactor/backend-ca-03-atomic-append` at `1894ab2` (Task 3 of the Clean Architecture plan is documented, not started) |
| Commits on the branch | `cde9466` spec, `6e096ab` plan |
| Spec (approved by the user 2026-11-05) | `backend/docs/superpowers/specs/2026-11-05-remove-kafka-design.md` |
| Plan (written; user has not yet reviewed it) | `backend/docs/superpowers/plans/2026-11-05-remove-kafka.md` |
| Earlier accepted design and plan (amended by this work) | `backend/docs/superpowers/{specs,plans}/2026-11-04-backend-clean-architecture*.md` |
| Previous handoffs | `backend/docs/qa/HANDOFF-2026-11-04-clean-architecture.md`, `backend/docs/superpowers/handoffs/2026-11-04-task-3-luna.md` |

Branch state: only `ca-01` and `ca-02` are on origin; `ca-03` and this branch are local. The `main` checkout at `/Users/lap15231/Desktop/Onboarding_Project/chat-onboard` has untracked `frontend/docs/superpowers/handoffs/` files that are not ours; leave them.

## Decisions already made (do not reopen)

- Remove Kafka first, as the plan's Tasks 1 to 6; continue Clean Architecture Tasks 3 to 6 and 8 to 14 afterwards. Task 7 of the old plan becomes a "removed" stub; Tasks 8 to 14 keep their numbers.
- Drop the `chat stats` role (its only input was Kafka). Keep the schema untouched, including the outbox `partition` column.
- `parsePeer` accepts old three-field peer entries (`node|addr|mode`) and ignores the third field.
- Old Kafka milestone docs stay as history with a "superseded" banner.
- The frontend `tests/live` cleanup is a separate PR/branch (plan Task 7) and must land with or after the backend compose change.

## Not decided

The user has not chosen an execution method. Recommended was native, one task at a time, then one whole-branch review. Ask before starting, and do not claim a method was chosen. The user also has not yet reviewed the written plan.

## Not done and not verified

- No product code, test, script or compose file has changed. No baseline has been run: no Go, no Docker, no e2e. The last known numbers (Task 3 handoff) were 486 passed, 0 failed, 32 skipped; most skips were Kafka tests.
- The cloud shell used for planning had no Docker and no Go. Go and Docker steps (plan Tasks 1, 4, 6 and the frontend checks) need the Mac.

## Environment

- Go 1.26.10. On the Mac the earlier sessions used `/private/tmp/backend-ca-toolchain/go/bin/go`.
- `CHAT_PG=postgres://chat:chat@localhost:55432/chat`, `CHAT_REDIS=localhost:56379`, `CHAT_TEST_DB=chat_ca_verify`, `CHAT_TEST_REDIS_DB=12`. Never touch the demo DB `chat` or Redis DB 0. Run packages with `-p 1`.
- Latest frontend branches were 14, 15 and 16 (`refactor/frontend-architecture-16-layer-docs`) and are moving because another session is active. Pin the SHA when you run the frontend e2e.
- The Clean Architecture docs mention a worktree at `/Users/lap15231/.codex/worktrees/16e9/...`; it is not reachable from every session. Work from this branch in a fresh worktree.

## Gotchas found this session

- A git worktree created inside a session VM can be pruned by another session's `git worktree prune`, because its path is "prunable" from their machine. Do not delete the `locked` marker git creates; this branch's worktree was lost once and re-created with `git worktree add --lock`. Commits were not lost.
- In a sandboxed session, git cannot delete its own `.lock` files in the connected repo until delete permission is granted. Remove only lock files your own command left.
- `internal/router/kafka_test.go` defines the `envelopes` helper that `receipt_test.go` still uses. Move it before deleting the file (plan Task 3, step 3).
- `internal/architecture/testdata/legacy-ceiling.json` has 12 `"task": 7` rows and `legacy.json` has 10. Remove them from both. `TestLegacyAllowanceCannotGrow` only checks that current rows are a subset of the ceiling.
- The e2e harness's `newCluster(t, busMode)` has 22 callers (20 in `direct_test.go`, 1 in `deskflow_test.go`, plus `kafka_test.go`, which is deleted).
- There is no existing direct-mode duplicate-SEND test in `internal/router`; the plan adds `TestDuplicateSendStillStartsFanout`.

## First steps for the next session

1. `git switch refactor/backend-ca-03b-remove-kafka` (or a fresh locked worktree on it). Confirm `git log` shows `6e096ab` and a clean tree.
2. Ask the user to confirm the plan and the execution method.
3. Run plan Task 1 (baseline) on the Mac before any deletion, and keep the baseline JSON for Task 6's by-name comparison.
4. Follow the plan task by task. Each task has its own commit; use the commit trailers in the plan. No push, merge or deployment.
