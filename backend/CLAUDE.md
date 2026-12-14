# Chat Clone — agent instructions

This repository is a small Go learning sandbox that models a distributed chat backend. Read
[`docs/ONBOARDING.md`](docs/ONBOARDING.md) for the package map and request flows, and
[`README.md`](README.md) for runnable demos and milestone behavior. The layer rules and the package map are in
[`docs/architecture.md`](docs/architecture.md); `internal/architecture` fails the build on a forbidden import.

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
- Trace the affected path before editing: `contract/proto → cs/adapters/tcp → cs/adapters/corehttp → core/adapters/http/chat → core/application/chat → core/adapters/postgres → delivery`.
- Keep changes narrow. Do not move packages or change protocol/database behavior unless the task
  explicitly requires it and the matching tests/spec are updated.

## Project shape

```text
cmd/chat/       single binary and role wiring
internal/contract/proto  wire frames and message schemas
internal/cs/adapters/tcp client TCP sessions, push queue (MSG_BATCH in pts order, reorder buffer, SYNC_NEEDED), delivery to sockets
internal/cs/adapters/{corehttp,redis} calls to the cores (breakers, failover); presence and delivery channel
internal/cs/application/session CS policies: retry budget, SEND rate limit, core order, cursor coalescing
internal/core/adapters/http/chat HTTP handlers of the core (SEND, receipts, /hello; getDifference and history on the public mux)
internal/core/application/chat use cases: sequencing, send, getDifference/history, receipts
cmd/chat/corewire wiring of the chat plane
internal/core/adapters/redis lease, peer-directory and fan-out backends (ownership policy lives in core/application/chat)
internal/core/application/conversation membership cache
internal/core/adapters/postgres Postgres source of truth: messages and outbox, membership, media, saga jobs, keys and mailbox, the hash-chained audit log
internal/core/application/{identity,audit} key directory, mailbox and E2EE-mode use cases; audit record, verify and tail
internal/core/application/delivery fan-out, background scheduler and outbox sweeper
internal/core/adapters/{redis,postgres} inbox, cursors, presence, publisher; outbox and its batcher
internal/client/{application,adapters} terminal client: engine and durable state, adapters for TCP, HTTP upload, state file, E2EE (adapters/e2ee), crypto session and terminal; composed in cmd/chat/clientwire
internal/tools/{load,sim} stress test and day simulation (flat packages; they may import only the client unit, domain, contract and platform)
internal/core/application/media upload, download, attachment use cases and the processing saga; HTTP in core/adapters/http/media, bytes in core/adapters/filesystem, rows and saga jobs in core/adapters/postgres, scan and preview in core/adapters/filesystem
internal/platform/auth  opt-in identity verification
internal/client/adapters/e2ee client-only cryptographic primitives
internal/core/adapters/http/keys HTTP key directory and mailbox (/keys/*), wired by corewire.NewKeys
internal/testenv shared real Postgres/Redis test setup
deploy/, scripts/, migrations/ local infrastructure and operations
```

## Non-negotiable invariants

- `conversation.Partitions` is fixed at 16; leases and epoch fencing follow `conv_id % 16`.
- `postgres.Messages.AppendBatch` (and `Append`, a batch of one) is one transaction, in this order:
  register (user/device rows; refuses a disabled user or revoked device) → per-item dedupe (dup /
  rejected id_reused) → recall lock (a recall is alone in its batch) → epoch fencing → per message:
  insert at contiguous server_ids, recall blank/audit, outbox insert (keyed
  `(conv_id, server_id, kind, rev 0)`; no event row since v1/4), optional notify → conversations row FOR SHARE + active members → ONE pts
  range per member (`appendUpdates(count = n)`: `user_pts` rows locked sorted, LAST before COMMIT).
  No dev_seq (v1/2). ACK only follows commit. Running cores disable outbox NOTIFY and use polling/pumps.
- The outbox is keyed `(conv_id, server_id, kind, rev)` (message or recall rows) and swept with a lease: `ClaimStale` stamps
  `locked_until` and `lock_token`, runs fan-out with no transaction open, and deletes or backs off
  only `WHERE lock_token = $token`. An expired lease is claimed again, so delivery stays at-least-once.
- Postgres is the source of truth. Fast fan-out may duplicate or fail; the durable outbox must
  remain recoverable by the outbox sweeper (core/application/delivery).
- `migrations/001_init.sql` is the single idempotent schema file. Append guarded statements with a
  milestone header; do not create a second migration system.
- The CS speaks protocol v11 only. Reactions have their own log.
  Frame numbers are append-only; removed frames (DELIVER, SYNC, SYNC_RESULT, INBOX, INBOX_RESULT, SEND,
  ACK, REACT_ADD, REACT_CLEAR, REACT_ACK, REACT_REJECT, EVENT, EVENT_SYNC, EVENT_SYNC_RESULT, REACTS,
  REACTS_RESULT, REACT_READ) keep their numbers, answered with bad_request. Ops go in REACT, answered by
  REACT_ACK_BATCH with one log seq per applied op and a code per rejected op. REACT_SIGNAL carries the
  chat and its log seq only (`effects` names long-pressed messages). Clients compute counts from `GET /reacts/log`.
  `Frames.ApplyMessage` via `reaction.Service.ApplyBatch` decides one transaction per message and
  writes to neither `user_updates` nor the outbox. The CS
  react limits are the device bucket and Redis `rl:react:acct:{user}`; a batch over either is forwarded
  to the core with `over_budget_ms` so a resend of an applied batch still gets its ACK.
- Auth, E2EE and TLS are opt-in. Server code (`internal/core`, `internal/cs`) must not import `internal/client/adapters/e2ee` or `cryptosession`; `internal/architecture` enforces it.
- Encrypted messages remain opaque (the CS pushes the ciphertext as is). Client state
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
set -a; . ./.env; set +a   # CHAT_PG, CHAT_REDIS come from backend/.env (see .env.example)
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
