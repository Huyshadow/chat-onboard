# Zalo Clone — agent instructions

This repository is a small Go learning sandbox that models a distributed chat backend. Read
[`docs/ONBOARDING.md`](docs/ONBOARDING.md) for the package map and request flows, and
[`README.md`](README.md) for runnable demos and milestone behavior.

## Before changing code

- Read [`AGENTS.md`](AGENTS.md) and the backend workflow in
  [`.agents/skills/zalo-backend/SKILL.md`](.agents/skills/zalo-backend/SKILL.md).
- Inspect `git status --short` first. Preserve existing dirty work and identify it separately in
  the final report.
- Use CodeGraph first for symbol/caller exploration when it is available; otherwise use targeted
  `rg` searches. Do not dump or read the entire repository without a reason.
  Start with at most 10 results and 1–2 dependency hops; verify actual source and tests before edits.
  Check dynamic HTTP/Redis/Kafka/SQL boundaries in source. See `docs/codegraph.md`; do not install
  the tool routinely. CLI-only sessions run `bash scripts/codegraph.sh sync` after source edits.
- Trace the affected path before editing: `proto → cs → router → sequencer/store → fanout/relay`.
  For Kafka, include `store/outbox → bus → consumer → fanout`.
- Keep changes narrow. Do not move packages or change protocol/database behavior unless the task
  explicitly requires it and the matching tests/spec are updated.

## Project shape

```text
cmd/zalo/       single binary and role wiring
internal/contract/proto  wire frames and message schemas
internal/cs     client TCP sessions, compatibility, routing to cores
internal/router HTTP handlers and conversation authorization
internal/sequencer partition ownership and lease epochs
internal/store Postgres source of truth, outbox, media, audit log
internal/fanout inbox pointers and CS delivery
internal/relay  durable outbox recovery
internal/bus    optional Kafka pumps, consumer, DLQ and replay
internal/cli    local client, durable outbox and E2EE integration
internal/media  HTTP chunked/resumable media flow
internal/auth  opt-in identity verification
internal/e2ee  client-only cryptographic primitives
internal/keys  HTTP key directory and mailbox
internal/testenv shared real Postgres/Redis/Kafka test setup
deploy/, scripts/, migrations/ local infrastructure and operations
```

## Non-negotiable invariants

- `sequencer.Partitions` is fixed at 16; Kafka partitioning follows `conv_id % 16`.
- `store.Append` keeps dedupe, Postgres epoch fencing, message insert, outbox insert, and optional
  notify in one transaction, in that order. Recall blanks the original in that transaction.
  ACK only follows commit. Running cores disable outbox NOTIFY and use polling/pumps.
- Postgres is the source of truth. Fast fan-out may duplicate or fail; the durable outbox must
  remain recoverable by the relay/pump.
- `migrations/001_init.sql` is the single idempotent schema file. Append guarded statements with a
  milestone header; do not create a second migration system.
- DeskFlow is a v1 client: `ERROR.ref` is only for a failed SEND, and new error codes must be
  rewritten in `internal/cs/compat.go`.
- Auth, E2EE and TLS are opt-in. Server routing/store code must not import `internal/e2ee`.
- Encrypted messages remain opaque; v1/v2 placeholders preserve sequence numbers. Client state
  persists before SEND; retries reuse stored ciphertext. Core shutdown drains HTTP/workers/fan-outs
  before stopping renewal and releasing leases; see `cmd/zalo/core.go`.
- This is teaching material: preserve explanatory comments and update the relevant README/spec
  when behavior or a learning milestone changes.

## Commands

```bash
go build -o bin/zalo ./cmd/zalo
scripts/demo.sh up                         # Postgres + Redis + core/CS demo
scripts/demo.sh status
scripts/demo.sh logs core-1
scripts/demo.sh down
bin/zalo cli --user alice --device phone --cs 127.0.0.1:7001
scripts/e2e.sh                             # background suite; scripts/e2e.sh status
scripts/qa.sh gate                         # other stages: deskflow e2e live sim chaos electron
```

For integration tests, start the required Docker profiles and use test-only databases:

```bash
docker compose --profile kafka --profile replica --profile etcd up -d --wait
export ZALO_PG=postgres://zalo:zalo@localhost:55432/zalo ZALO_REDIS=localhost:56379
export ZALO_KAFKA=localhost:59092,localhost:59093,localhost:59094
export ZALO_PG_REPLICA=postgres://zalo:zalo@localhost:55433/zalo ZALO_ETCD=http://127.0.0.1:52379
go vet ./... && go test -p 1 -race -v ./...
```

`-p 1` is required because packages share a test database. Missing integration env vars cause
tests to skip, so inspect output for skips before claiming coverage. Never point tests at the demo
database; `internal/testenv` defaults to `zalo_test` / Redis DB 1 and TRUNCATEs/FLUSHDBs them.
Check `ZALO_TEST_DB` / `ZALO_TEST_REDIS_DB` overrides first. Kafka tests create/clean `test.<n>.`
topic prefixes. Never overlap chaos suites with demos or DeskFlow live E2E; they share containers.

## Completion report

Use [`docs/agent-output.md`](docs/agent-output.md). Report the branch/base commit, pre-existing
versus new changes, exact verification commands, skipped coverage, and remaining work. Do not
claim a green integration run when infrastructure or tests were skipped.
