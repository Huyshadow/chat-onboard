# Backend unit stack: Mac verification

Branch `refactor/backend-units-R11`, rebased onto freshly fetched `origin/main` (`6aaed02`). All 17 task branches R0–R11 (including lettered tasks) preserve the new layout while retaining main’s removal of etcd and read replicas. One cumulative PR targets main, as requested. No merge is authorized or performed.

## Completed checks

| Check | Result |
| --- | --- |
| Frontend lint and typecheck | passed |
| Frontend complete unit/contract suite | 831 passed, 0 failed |
| Frontend real TCP/HTTP transport suite | 33 passed, 0 failed |
| Frontend stress suite | 61 passed, 0 failed |
| Browser build and Electron package | passed |
| Production-output browser/Electron E2E | 23 passed; 7 pre-existing reaction acceptance placeholders remain fixme/skipped |
| Same UI suite with real-backend browser/Electron messaging | 23 passed; same 7 placeholders |
| Original backend process E2E plus frontend live lab | 21 top-level Go tests passed, including the 11-case real frontend runtime lab |
| New process E2E boundary matrix and startup checks | 16 tests/subtests passed, 0 failed, 0 skipped |
| Healthy load baseline | all correctness fields match: 20 ACKed/owed/live/log rows, no lost/duplicate/unacked/failed messages, empty outbox, check.ok=true |
| Independent source and test review | no confirmed important findings |
| git diff --check | passed |

The first R11 race gate ran 526 tests: 525 passed, `TestHotQueriesUseTheirIndex` failed because Postgres chose a bitmap index scan plus a sort. The expected index was present. The source and exact plan were inspected before retrying. The first isolated diagnostic was blocked by missing test containers (connection refused); after restoring services the unchanged test passed three times. Full serial verification below is still in progress and remains authoritative.

Packaged Playwright was attempted and rejected by the app’s existing security guard because Playwright injects `--inspect` and `--remote-debugging-port`. The guard was preserved; passing production-output UI tests are not a claim that packaged Playwright passed. The seven reaction placeholders were not added or bypassed by this change.

## Per-branch gates

Each branch runs its documented `bash scripts/ca-gate.sh <label> <packages...>` with Go 1.26.10, gofmt, vet, build, architecture race tests and serial package race tests. R11 runs `--full` and verifies preserved baseline test names. Separate temporary snapshots avoid switching the active worktree during tests.

| Task | SHA | Result | Passed | Failed | Skipped |
| --- | --- | --- | ---: | ---: | ---: |
| R0 | `b4b0d66` | passed | 66 | 0 | 0 |
| R1 | `44eda6c` | passed | 256 | 0 | 0 |
| R2 | `c8e21ef` | passed | 178 | 0 | 0 |
| R3a | `4c525a7` | passed | 140 | 0 | 0 |
| R3b | `f3d8f4c` | passed | 171 | 0 | 0 |
| R3c | `dc45080` | passed | 134 | 0 | 0 |

Remaining task gates and the final `scripts/qa.sh gate` are pending. Do not treat this PR as fully verified until this record is updated.

## Changes from verification

- Gate prerequisites no longer require removed etcd/replica services; exactly their seven obsolete baseline test names were removed. No allowance or dependency rule was relaxed.
- Receipt extraction owns its primary-sequence port and test fixture. R4 retains the membership factory so intermediate branches build independently.
- Added process E2E rejection cases for empty/NUL/oversized UTF-8 payloads, missing identity, malformed JSON, malformed recall, negative cursors and non-member SEND/SYNC/READ/DELIVERED. Every refusal leaves the durable log empty. A subsequent exact 4000-byte UTF-8 message gets sequence 1, persists unchanged, reaches a real recipient and deduplicates on retry.
- Startup E2E rejects the removed --lease, --etcd and --pg-replica flags.
- Documentation points to primary-only SYNC and Redis ownership. Frontend/DeskFlow source is unchanged.

## Evidence and preserved work

Go 1.26.10 darwin/arm64; Node 24.22.2; pnpm 10.33.0; Postgres 17; Redis 7. Backend gates use chat_ca_verify/Redis12. Process and UI E2E use the separate chat-learning-live Docker project, chat_e2e/Redis2 and chat_ui_test/Redis4. Healthy load uses a fresh database and Redis11.

Ignored artifacts: backend/.run/stack-verification (process JSONL, load reports), backend/.run/ca/R11.json (first gate), frontend/.run/stack-verification (lint/typecheck/unit/transport/stress/build/package/UI logs), frontend/.run/live (real-backend UI log). Branch snapshots and gate SHA/results are /private/tmp/chat-stack-verify/gates and gate-results.json. Full pre-rebase backup: /private/tmp/chat-stack-verify/pre-rebase.bundle.

Seven earlier untracked handoffs are preserved. The final original handoff is committed with a superseding verification note. Main checkout’s unrelated IndexedDB branch, .pnpm-store and Claude outputs are untouched. Test services remain running for verification; owned temporary load core/CS processes were drained.
