# ZL-M2 Outbox + Pipelining Implementation Plan

> **Code moved.** The `internal/...` paths below name the layout at the time this was written. The packages now live in the unit layout (`core`, `cs`, `client`, `tools`, `domain`, `contract`, `platform`); see [`docs/architecture.md`](../../architecture.md) for the current map.

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use `- [ ]`.

**Goal:** Durable fan-out via a Postgres transactional outbox + sweeper, and pipelined client sends kept in order by a per-device sequence.
**Spec:** `docs/superpowers/specs/2026-10-04-backend-design.md` § ZL-M2.

## Review Focus
1. Two sweepers on one stale row → processed once (SKIP LOCKED). Task 1 test.
2. Retry of a committed message with a dev_seq → dup ACK, never out_of_order. Task 2 test.
3. Device lost its state file (dev_seq restarts at 1) → client renumbers and recovers. Task 3 test.
4. Error on message 1 of a window of 3 → resend 1,2,3 in order (go-back-N). Task 3 test.
5. Fan-out fails on the fast path → outbox row stays and the sweeper delivers. Task 1 test.

### Task 1: outbox table, store API, relay, router wiring, chaos flag
- [ ] Tests: `store` ClaimStale returns only rows older than the threshold and deletes them after fn ok; concurrent claimers split rows with no double; `router` with SkipFanout → no envelope until `relay.SweepOnce` → one envelope.
- [ ] Implement schema, `Append` inserts outbox row, `DoneOutbox`, `ClaimStale`, `relay.Sweeper{Run,SweepOnce}`, router `DoneOutbox` after fan-out, `Config.SkipFanout`, `--chaos-skip-fanout`.
- [ ] `go vet`, `go test -p 1 -race ./...`, commit.

### Task 2: dev_seq on the server
- [ ] Tests: dev 1 ok, dev 3 → OutOfOrderError{Expect:2}; dev 0 unchecked; retry of dev 1 (same id) → dup; router 409 with expect; CS passes expect.
- [ ] Implement column + index, check in `Append`, 409 mapping, `ErrorMsg.Expect`, `callError.expect`.
- [ ] Verify, commit.

### Task 3: pipelined client
- [ ] Tests (fake CS): window of 3 sent before any ACK; retry on #1 → resend 1,2,3 in order; head out_of_order expect 51 → resent with dev_seq 51; `--lag` keeps order.
- [ ] Implement `State.DevSeqs`, Enqueue numbering, `Renumber`, window/go-back-N in `pump`, lag writer, `burst`, `--window`, `--lag`.
- [ ] Verify, live demos 5 and 6, docs (README demos + patterns, ZL-M2.md, HANDOFF), commit.
