# Chat Clone — agent instructions

This repository is a small Go learning sandbox that models a distributed chat backend. Read
[`docs/ONBOARDING.md`](docs/ONBOARDING.md) for the package map and request flows, and
[`README.md`](README.md) for runnable demos and milestone behavior.

## Before changing code

- Read [`AGENTS.md`](AGENTS.md) and the backend workflow in
  [`.agents/skills/chat-backend/SKILL.md`](.agents/skills/chat-backend/SKILL.md).
- Inspect `git status --short` first. Preserve existing dirty work and identify it separately in
  the final report.
- Use CodeGraph first for symbol/caller exploration when it is available; otherwise use targeted
  `rg` searches. Do not dump or read the entire repository without a reason.
  Start with at most 10 results and 1–2 dependency hops; verify actual source and tests before edits.
  Check dynamic HTTP/Redis/SQL boundaries in source. See `docs/codegraph.md`; do not install
  the tool routinely. CLI-only sessions run `bash scripts/codegraph.sh sync` after source edits.
- Trace the affected path before editing: `proto → cs → router → sequencer/store → fanout/relay`.
- Keep changes narrow. Do not move packages or change protocol/database behavior unless the task
  explicitly requires it and the matching tests/spec are updated.

## Project shape

```text
cmd/chat/       single binary and role wiring
internal/contract/proto  wire frames and message schemas
internal/cs     client TCP sessions, compatibility, routing to cores
internal/router HTTP handlers and conversation authorization
internal/sequencer partition ownership and lease epochs
internal/store Postgres source of truth, outbox, media, audit log
internal/fanout inbox pointers and CS delivery
internal/relay  durable outbox recovery
internal/cli    local client, durable outbox and E2EE integration
internal/media  HTTP chunked/resumable media flow
internal/auth  opt-in identity verification
internal/e2ee  client-only cryptographic primitives
internal/keys  HTTP key directory and mailbox
internal/testenv shared real Postgres/Redis test setup
deploy/, scripts/, migrations/ local infrastructure and operations
```

## Non-negotiable invariants

- `sequencer.Partitions` is fixed at 16; leases and epoch fencing follow `conv_id % 16`.
- `store.Append` is one transaction, in this order: register (user/device rows; refuses a disabled
  user or revoked device) → dedupe → dev_seq → recall lock → epoch fencing → message insert →
  recall blank/audit → `message_created` event → outbox insert (keyed by `event_seq`) → optional
  notify. ACK only follows commit. Running cores disable outbox NOTIFY and use polling/pumps.
- The outbox is keyed `(conv_id, event_seq)` and swept with a lease: `ClaimStale` stamps
  `locked_until` and `lock_token`, runs fan-out with no transaction open, and deletes or backs off
  only `WHERE lock_token = $token`. An expired lease is claimed again, so delivery stays at-least-once.
- Postgres is the source of truth. Fast fan-out may duplicate or fail; the durable outbox must
  remain recoverable by the relay/pump.
- `migrations/001_init.sql` is the single idempotent schema file. Append guarded statements with a
  milestone header; do not create a second migration system.
- DeskFlow is a v1 client: `ERROR.ref` is only for a failed SEND, and new error codes must be
  rewritten in `internal/cs/compat.go`.
- Auth, E2EE and TLS are opt-in. Server routing/store code must not import `internal/e2ee`.
- Encrypted messages remain opaque; v1/v2 placeholders preserve sequence numbers. Client state
  persists before SEND; retries reuse stored ciphertext. Core shutdown drains HTTP/workers/fan-outs
  before stopping renewal and releasing leases; see `cmd/chat/core.go`.
- This is teaching material: preserve explanatory comments and update the relevant README/spec
  when behavior or a learning milestone changes.

## Commands

```bash
go build -o bin/chat ./cmd/chat
scripts/demo.sh up                         # Postgres + Redis + core/CS demo
scripts/demo.sh status
scripts/demo.sh logs core-1
scripts/demo.sh down
bin/chat cli --user alice --device phone --cs 127.0.0.1:7001
scripts/e2e.sh                             # background suite; scripts/e2e.sh status
scripts/qa.sh gate                         # other stages: deskflow e2e live sim chaos electron
```

For integration tests, start Postgres and Redis and use test-only databases:

```bash
docker compose up -d --wait
export CHAT_PG=postgres://chat:chat@localhost:55432/chat CHAT_REDIS=localhost:56379
go vet ./... && go test -p 1 -race -v ./...
```

`-p 1` is required because packages share a test database. Missing integration env vars cause
tests to skip, so inspect output for skips before claiming coverage. Never point tests at the demo
database; `internal/testenv` defaults to `chat_test` / Redis DB 1 and TRUNCATEs/FLUSHDBs them.
Check `CHAT_TEST_DB` / `CHAT_TEST_REDIS_DB` overrides first.
Never overlap chaos suites with demos or DeskFlow live E2E; they share containers.

## Completion report

Use [`docs/agent-output.md`](docs/agent-output.md). Report the branch/base commit, pre-existing
versus new changes, exact verification commands, skipped coverage, and remaining work. Do not
claim a green integration run when infrastructure or tests were skipped.
