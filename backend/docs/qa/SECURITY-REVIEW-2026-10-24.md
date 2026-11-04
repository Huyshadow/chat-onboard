# Local security and performance review

> **Latest continuation:** Docker/socket/package access was restored. Full server race
> and E2E gates, all 1,834 DeskFlow tests, packaged/live Electron, and the fresh healthy
> 1,000-user run passed. Real chaos still fails media upload availability; fleet recovery
> latency remains informational. Four additional fixes are committed locally; nothing pushed.
> See the [HTML report](QA-REPORT-2026-10-24.html) and
> [continuation evidence](QA-CONTINUATION-2026-10-24.md).
> The sections below record the earlier restricted session.

Date: 2026-10-24. Systems: this server and sibling `deskflow`.
Related: [QA results](QA-RESULTS.md), [test plan](QA-PLAN.md).

## Scope and method

The user requested adversarial security checks, a defender review, fixes, performance
verification for 1000 users, E2E tests, and documentation. A review agent inspected
resource bounds and trust boundaries; a defender agent checked existing defenses and
reproduced a performance-measurement bug. The main agent reproduced and fixed the
server cursor defects. A session restart interrupted agents; saved edits were inspected
before continuing their work.

Execution was limited to source review, in-process test fixtures, local files and
service-independent tests. No host compromise or live penetration test was performed.
This session denied Docker socket access, localhost binds/connections and required
package fetching. These limitations prevent a complete security or capacity sign-off.

## Confirmed findings

### SEC-1: cursor updates bypassed the bounded session queue

**Impact: resource exhaustion; conditional on an active session and slow core calls.**
SEND has a device budget and the socket outbox is bounded, but the asynchronous
READ/DELIVERED coalescer accepted a new map entry for every distinct
`(endpoint, conversation ID)`. Conversation membership is checked later by the core,
so invalid IDs could consume CS memory before authorization rejected them.

Reproducer: `internal/cs/cursor_security_test.go`, `TestCursorQueueIsBounded`.
An in-process session with its flusher blocked received 20,000 distinct IDs.
Before the fix, the queue retained all 20,000. No socket, real account, or live service
was used to demonstrate the missing bound.

Fix: `internal/cs/cs.go` now limits pending cursor keys to the existing 256-slot
session budget. An additional distinct key closes the session and clears queued work.
Updates to a key already present still retain its highest sequence at capacity.
The flusher can separately hold a detached batch of up to 256 keys; the bound applies
to the pending map, not the sum of pending and active work.

Regression checks:

- `TestCursorQueueIsBounded`: overflow closes the session rather than growing memory.
- `TestCursorQueueCoalescesAtCapacity`: a newer sequence for an existing key is accepted.

This limits one source of resource amplification; it is not a general DoS guarantee.
Legitimate clients with more than 256 distinct pending endpoint/conversation keys can
also be disconnected. Their reconnect/SYNC behavior and the latency effect of this
new bound must be exercised in the live load and E2E suites.

### SEC-2: disconnected sessions continued cursor work

**Impact: wasted core work during disconnect/reconnect storms.**
The flusher used the server lifetime context. Closing a client socket did not cancel
its queued or in-flight cursor work. The original in-process regression observed one
core request after the session had already closed.

Fix: `internal/cs/session.go` gives each session a cancellation context. Closing a
session cancels it and clears pending cursors. The flusher's request context follows
both server cancellation and session cancellation; it stops draining on either.

Regression checks:

- `TestClosedSessionDoesNotFlushCursors`: no core call for a closed session.
- `TestDisconnectCancelsInFlightCursor`: a request blocked in a custom transport is
  canceled when its session closes, and the flusher exits.

### PERF-1: the fleet's ACK percentile omitted fast ACKs

**Impact: incomplete and biased performance evidence.**
The saved healthy run recorded 322 DeskFlow sends but only 4 ACK latency samples.
The lab inserted the send start time after awaiting a reply polled every 50ms. An ACK
could be logged first; the collector then found no send start time and dropped it.
This is a QA instrumentation defect, not evidence of lost messages.

Fix: DeskFlow's `tests/helpers/fleet-ack-metrics.ts` correlates first-send and first-ACK
timestamps in either arrival order and samples each ID once. The fleet report checks
that every acknowledged send has a sample. The server-side report consumer also
requires complete, nonempty ACK samples before accepting the fleet report.

Regression tests cover ACK-before-reply, ACK-after-reply, duplicate ACK events,
concurrent sends, unrelated IDs, and incomplete/invalid sample populations. The old
collector behavior failed three of the four initial focused regression tests.
The historical DeskFlow ACK p99 of 130ms must be remeasured after this fix.

## Defenses checked

DeskFlow's focused run passed **385 tests across 24 files**. The selected files cover:

- Trusted IPC sender/origin checks, schema validation, request limits and port routing.
- App asset path containment, workspace path guards and portable note-name rules.
- CSP, navigation, permission and download policies.
- Database encryption and tamper rejection; DAL proxy/store boundaries.
- Media serving and protocol validation, debug-switch refusal, startup order, fuses,
  quarantine, frame validation and log sanitization.

The defender also inspected media redirects and local media URL restrictions,
workspace realpath/parent identity checks, and asset containment. No additional
exploitable defect was confirmed in that review. Passing helper tests does not prove
these controls are correctly wired in a running Electron process.

Server authentication tests passed with race detection. They exercise token validation,
signed request headers, caller identity and bearer handling. The router source checks
membership before conversation operations. Authorization against real database rows,
TLS handshakes and cross-user media access still require service/E2E execution.

## Performance results and limits

- Standard DeskFlow stress: 67 tests passed.
- Expanded chat engine stress: 300 seeds, 327 total tests passed.
- Expanded real database/DAL recovery: 300 seeds passed.
- Saved healthy network load: 1000 users, 20 DeskFlow runtimes, zero failed Go sends,
  zero missing owed deliveries, ACK p99 29/65ms normal/peak, delivery p99 34/85ms.
- The saved load used `auth: false` and direct fan-out; it does not demonstrate
  authenticated deployment performance or Kafka capacity.
- No live 1000-user run has been completed after the fixes in this review.

The saved 1000-user report remains evidence for the original server latency and
correctness assertions, but its DeskFlow ACK latency sampling is defective. The
earlier chaos report is also invalid as crash-recovery evidence because its kills
targeted stale PIDs. See [QA results](QA-RESULTS.md) for the exact outstanding stages.

## E2E and operational follow-up

The server E2E runner exited at its Docker prerequisite. DeskFlow production Vite
bundles built, but Electron Forge packaging failed with `TypeError: fetch failed`
before Electron tests could start. The full DeskFlow unit suite also reported 33
`listen EPERM` errors in local TCP/HTTP fixtures. These checks have not passed.

Run the full service gate, authenticated authorization/media scenarios, healthy and
chaos 1000-user workloads, live interop, and packaged Electron security specs with
normal local service access. Verify cursor queue behavior under a slow core and a
reconnect storm, and check the fleet ACK sample count against acknowledged sends.
Record the new measurements and any failures before signing off.

`caffeinate -i` was started and verified through `pmset -g assertions` to keep the Mac
awake during the work. Keeping the machine awake does not grant Docker or network
permissions.
