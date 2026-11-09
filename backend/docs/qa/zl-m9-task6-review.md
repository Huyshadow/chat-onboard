# ZL-M9 Task 6 review and stack publication

Date: 2026-11-09

## Result

Repository: Huyshadow/chat-onboard, backend. Branch: `feat/zl-m9-6-outbox`.
Task 6 review range: `1e68daf..059a5af`; stack base: `1204d58` (freshly fetched
`origin/main`, no divergence). The working tree was clean at entry; all prior task commits
are pre-existing work. This session adds only the Unicode retry correction, its regression
and this review record. No merge or history rewrite was performed.

## Findings and changes

[minor, fixed] `internal/store/store.go`, `deliverClaimed`: a publish error with 499 ASCII
bytes followed by `é` was cut inside its UTF-8 encoding by the 500-byte limit. PostgreSQL
rejected the failure settlement with SQLSTATE 22021, leaving the batch leased until expiry.
Truncation now keeps complete characters. `TestFailedPublishRecordsUnicodeError` reproduced
the failure before the correction and verifies attempts, stored error, lease release and
retry scheduling after the correction.

Independent review covered pending-row migration/reruns, event-sequence completion call sites,
duplicate retries, notifications, pooled connection release before fan-out, and both token
fences. Follow-up review found no remaining issue in the correction. No other confirmed
production findings. Minor test maintenance opportunities remain: reliable early-failure
cleanup for blocked sweepers, and explicit stale-token failure-update regression coverage.
Delivery exceeding the 30-second lease may duplicate, as documented by at-least-once semantics.

## Verification

Runtime: Go 1.27.3 darwin/arm64; module minimum 1.26.10. Existing healthy Postgres 17 and
Redis 7 containers were left running. Test overrides: `CHAT_TEST_DB=chat_m9_review_test`,
`CHAT_TEST_REDIS_DB=3`; `CHAT_PG` and `CHAT_REDIS` configured. Local service access required
sandbox escalation. No connection strings or secrets are recorded here.

| Command or check | Status | Evidence |
| --- | --- | --- |
| `git fetch origin` | passed | main remains `1204d58`; 0 remote-only / 11 local-only commits at entry |
| `go test -p 1 -count=1 ./internal/store -run '^TestFailedPublishRecordsUnicodeError$' -v` | failed before fix | Real Postgres SQLSTATE 22021; initial sandbox-only attempt separately failed to connect |
| `go vet ./...` | passed | Exit 0; `/private/tmp/chat-m9-vet.log` |
| `go test -p 1 -race -count=1 -json ./...` | passed | Exit 0; 522 passing test/subtest results, 30 tested packages, zero failed/skipped tests; three packages have no test files; `/private/tmp/chat-m9-gate.jsonl` |
| `git diff --check` and changed-file `gofmt -l` | passed | No whitespace/format output |
| `bash scripts/codegraph.sh sync` | unavailable | CodeGraph not installed; targeted source searches used, no installation attempted |
| Process E2E and 1,000-user sim comparison | not run | User reported source testing; no fresh E2E/benchmark claim made by this session |

## Remaining work

Publish the schema/design PR against main and Tasks 1–6 as chained draft PRs, each against
the preceding branch, per the implementation plan. Merge bottom-up; all cores must restart
together for the outbox schema upgrade. E2E, benchmark comparison and CI results remain
separate acceptance evidence. Update matching Notion tickets with PR links and actual scope;
RC-27 is schema-only here, so login/refresh rotation is still outstanding.
