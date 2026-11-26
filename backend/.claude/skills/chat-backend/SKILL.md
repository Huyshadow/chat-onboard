---
name: chat-backend
description: Implement, debug or review the Go backend in backend, including CS/core protocol compatibility, sequencer fencing, durable outbox delivery, media, auth and E2EE boundaries. Use for this repository's backend work; DeskFlow-only UI changes use its own deskflow-change skill.
---

# Work on the Chat backend

Read `CLAUDE.md` for commands and teaching conventions, then the relevant README section and milestone
spec. Inspect the current diff first: other work may be in progress. Keep the user's scope and preserve
their changes. If main synchronization was requested, fetch and inspect divergence before integrating;
report failed fetches instead of treating a cached remote ref as current.

## Decide from the code

For an unclear feature, trace the current request and ask only about a decision the repository cannot
answer. Compare plausible approaches and their tradeoffs when useful; an already specified bug fix
does not need a separate design approval. State the observable success condition before implementing.

Trace the affected path: `proto → cs → router → sequencer/store → fanout/relay`. Find an existing utility or convention before adding a layer. Keep protocol shape in
`internal/contract/proto`, not scattered throughout core handlers. The CS speaks v5 only (no compatibility
rewriting): frame numbers are append-only, and the removed DELIVER, SYNC, SYNC_RESULT, INBOX and INBOX_RESULT keep
their numbers and are answered `bad_request`. Pushes are `MSG_BATCH` updates at each member's pts, queued per socket
in `internal/cs/adapters/tcp/session.go` (200 ms reorder buffer, pts dedupe, `SYNC_NEEDED` when 20 updates each
stay unwritten > 1 s); catch-up is HTTP `GET /difference` (getDifference) and `GET /history` on the core.

## Preserve the durable guarantees

- `store.Append`: dedupe, partition fencing, message, outbox and optional notification are one transaction.
  Dedupe must survive retries after an ambiguous ACK; do not move fencing or persistence after the ACK.
- Partitions stay at 16. Epochs must fence stale owners in Postgres; a lease alone is insufficient.
- Fast-path delivery is an optimization. Failed work remains recoverable from the outbox; consumers and
  fan-out tolerate duplicates. Running cores currently skip outbox NOTIFY and poll; inspect the wiring
  rather than assuming every teaching lab is enabled in normal processes.
- DeskFlow is a v1 client. `ERROR.ref` names only a failed SEND. Catch-up errors have no ref; new error codes
  must be rewritten for v1. Validate changes with the compatibility tests and DeskFlow transport gate.
- Auth, E2EE and TLS are opt-in. Server code never imports `internal/client/adapters/e2ee` or `cryptosession`. Encrypted payloads remain opaque;
  v1/v2 placeholders preserve sequence numbers. Test both configured and unconfigured modes when affected.
- Append schema additions to the single idempotent `migrations/001_init.sql`; do not create a new migration
  system. Preserve function/test explanations: comments are learning material in this repo.

## Prove the failure, then fix it

Add a regression reproducing the actual trigger and observe failure before changing behavior. Use the
existing real-service fixtures in `internal/testenv`; do not substitute repository mocks for integration
behavior. Keep the correction narrow, and update affected README learning sections with the implementation.

For HTTP, identity, file handling or crypto changes, read [references/security.md](references/security.md).
For completing a change or QA handoff, read [references/verification.md](references/verification.md).
Finish with the shared report in `docs/agent-output.md` and disclose skipped coverage.

## Skill maintenance

Try the scenarios in [references/evaluation.md](references/evaluation.md) when changing this skill's
decisions. [references/sources.md](references/sources.md) records the upstream brainstorming, Anthropic
and OWASP material used to adapt this workflow. They are references, not required installed plugins.
