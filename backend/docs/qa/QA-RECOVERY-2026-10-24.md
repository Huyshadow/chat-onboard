# Recovery and throughput follow-up

Continues [the earlier QA run](QA-CONTINUATION-2026-10-24.md). Nothing pushed.
Evidence lives in `.run/qa-recovery/`; `baseline/` preserves the previous raw evidence.

## Reproduced defects and changes

### Media operations fail with a selected core

The real chaos runs previously lost eight or eleven upload attempts when core-1 died.
`UploadWithToken` now accepts explicitly configured fallback cores. Each idempotent
HTTP operation can try each configured core at most once on a transport interruption
or HTTP 500/502/503/504. A successful core is preferred for the remaining upload.
Authorization, membership, validation, size and hash refusals remain final. Cancellation
stops failover. Cores must share the media bytes and database; no endpoint is guessed.
The simulated client supplies its configured core list and rotates recipient reads on
transient failure as well.

Four service-backed regressions failed before the fix: create, status, chunk write and
completion. They pass afterward, including token-authenticated operations against the
real media handler and database. Permanent refusal cases verify that no alternate core
is called. A real-media recipient-read regression also failed before and passed after;
a 404 still stays final.

The chunk test additionally exposed an HTTP-body race: a server can answer before the
transport finishes reading the request body, while the uploader reuses its chunk
buffer. Each request now owns a copy. Race-enabled upload tests pass after this fix.

Fallbacks are opt-in to the Go upload API; an ordinary single-base caller retains its
single-base behavior. DeskFlow's existing attachment manager still retries only
`unavailable`, checks the file hash on every attempt, and retains its finite retry
budget. The fleet's upload workload is played by the Go simulated users.

Evidence: `upload-before.log`, `upload-after.log`, `media-read-before.log`,
`media-read-after.log`, `focused-server-after.log`.

### Catch-up backoff and reconnect delay

The fleet lab now retains the ten slowest acknowledged sends' stage timestamps, without
message text or file paths. Before changes, slow messages spent 12–13 seconds between
`saved` and their first `transmit`, then ACKed quickly. This was queue/recovery delay,
not evidence that a transmitted message was lost.

Two deterministic engine regressions reproduced redundant catch-up retry rounds and
failure to reset backoff after progress. Eight simultaneous SYNC errors previously
scheduled eight timers, jumping from 500ms to an 8-second jittered delay in one burst.
The engine now keeps one pending catch-up retry and resets its attempt budget when a
SYNC page advances the cursor. Cancellation, send ordering, outbox persistence and
SYNC-before-resend behavior remain.

A separate deterministic client regression showed that the normal exponential backoff
could miss the return of a server after an eight-second outage. After a connection has
stayed healthy for 30 seconds, a disconnect now opens a 30-second recovery window with
full-jitter reconnect backoff capped at two seconds. A longer outage returns to the
normal 16-second cap; flapping handshakes do not keep extending the fast window. The
recovery deadline uses a monotonic clock. Tests verify both recovery within two seconds
of server return and the return to longer backoff during a prolonged outage.

The chaos judge now enforces the explicit chaos budget for fleet ACK/database p99;
it no longer turns those verdicts into informational passes. Missing, over-budget and
overflow-sized measurements fail. The media verdict also displays upload failures as
well as read failures.

Evidence: `engine-before.log`, `engine-after.log`, `client-before.log`, `client-after.log`,
`fleet-judge-before.log`. Expanded engine stress after coalescing: 327 tests, 300 seeds.

### Commit notification contention at higher throughput

A diagnostic 1,000-user step run again passed 700 messages/s but missed the 500ms ACK
budget at 1,000 messages/s. Final p99 was about 2.8s in this profiled run, with no lost
messages after drain. PostgreSQL samples showed up to 28 sessions waiting on transaction
locks and 14 on object locks; a core CPU profile used 2.78 CPU seconds over 10.11 seconds.
Pool saturation rose while the database serialized notifying commits. This matches the
notification-lock limit already described in the README. Profiling adds overhead, so
these numbers are diagnostic evidence, not a direct replacement for the quiet baseline.

Running cores now skip per-message outbox NOTIFY. Direct mode polls the durable outbox
every 100ms and claims rows at least 500ms old. Kafka mode continues using its pumps.
The store's transactional-notification path remains available for the teaching lab;
membership invalidation still uses NOTIFY. Fencing, dedupe, message/outbox atomicity,
fsync and commit-before-ACK are unchanged.

A real-service regression failed with the old polling cadence: an orphaned row was not
recovered within 1.5 seconds without notifications. It passes with the new cadence.
This adds a small, fixed polling cost and retains the fast fan-out path; it does not
exchange durability for throughput. The final service and load gates must validate the
new default before a capacity improvement is claimed.

Evidence: `load-profile.json`, `load-profile.log`, `pg-waits.log`, `core-cpu.txt`,
`profile-vars-*.json`, `poll-before.log`, `focused-server-after.log`.

## Final gates and healthy rerun

- `go vet ./...` and the full race-enabled suite passed: **423 top-level tests**,
  **zero skips**, no races. All Postgres/Redis/Kafka/replica/etcd profiles were enabled.
- DeskFlow lint, all TypeScript configurations, **1,838 tests in 114 files**, and
  **67 standard stress tests** passed. Expanded engine stress passed **327 tests / 300 seeds**.
- Full real-process E2E passed **31 cases**, including all Kafka drills and six live
  DeskFlow interoperability cases. Poll-only recovery after ACK-before-fan-out crash
  measured **580ms**.

Healthy run **c7162**, 1,000 users including 20 real DeskFlow runtimes, passed
every SLO and correctness check:

- Normal/peak ACK p99 **36 / 42ms**; normal/peak delivery p99 **56 / 76ms**.
- Reconnect/storm catch-up **149 / 31ms**; receipt **36ms**; recall **119ms**; upload **65ms**.
- **16,631** Go ACKs and **200,519** owed deliveries; zero missing, lost or unACKed.
- **170 uploads**, zero failed uploads; **483/483** recipient reads succeeded.
- Zero redeliveries, full-outbox cuts, ERROR lines, panics or races.
- Fleet ACK/database p99 **37 / 80ms**; **299 sends / 299 ACK samples**;
  complete history with zero duplicates, refusals or unACKed sends.
- Server histogram: **715/715** ACKs within 500ms, zero budget burn; p99 **≤50ms**.

The measurements remain local, direct fan-out and auth-disabled. Kafka was stopped
for the direct workloads after its drills passed. No gates, builds or packaged runs
overlapped the measurements. Coverage was not regenerated in this follow-up.

## Final full chaos rerun: passed

Run **c7298**, 1,000 users / 20 real DeskFlow runtimes, passed every verdict,
including the now-enforced fleet latency budget. All four kill/start events took effect.

- Core down for ten seconds, CS down for eight seconds, plus 314-socket reconnect storm.
- Peak server ACK/delivery p99 **2673 / 2657ms**; reconnect/storm catch-up **32 / 66ms**.
- Fleet ACK/database p99 **5019 / 6505ms**, against the explicit **10,000ms** budget.
  Previous values were **17,932 / 15,937ms**, previously treated as informational.
- **164 successful uploads; zero upload failures**, versus eight failures before.
  **466/466** recipient media reads succeeded; upload p99 **156ms**.
- **16,947** Go ACKs; **209,730** owed deliveries; zero missing/lost/unACKed messages.
- Fleet **261 sends / 261 ACK samples**, all **6614** owed
  history entries present; zero duplicates, refused or unACKed sends.
- Two server redeliveries deduplicated; zero full-outbox cuts.
- Zero node ERROR lines, panics or races. Error logs remain informational under the
  chaos judge; this particular run had none.

Evidence: `.run/qa-recovery/chaos.json`, `chaos.log`, and the referenced fleet report
with slow-send timing samples. The healthy and chaos stage wrapper exited 0.

## Continued on 2026-10-25: capacity variability and invalid timing

The first post-fix step sweep still missed the 500ms ACK target at 1,000 messages/s
(about 2.4s p99). It preserved all 50,000 messages and 200,000 deliveries. A later
lock probe passed 700/1,000 messages/s at 356/187ms ACK p99, with all messages durable.
The capture showed some partition-row waits behind WAL writes and no remaining
notification-lock pileup. Removing notifications was insufficient to establish a
consistent 1,000-message/s guarantee; do not select only the passing run.

A three-window repeat subsequently reported delivery p99 of 1,998 and 4,923 seconds
inside nominal 30-second windows. Local ACK timing is monotonic, while encoded delivery
timestamps are wall-clock values. This is evidence of a host sleep or wall/monotonic
clock discontinuity, not a valid server-capacity measurement. The existing caffeinate
process prevented idle sleep but did not establish uninterrupted host execution.
The repeat's timing measurements are excluded from capacity sign-off; its separate
database accounting found zero lost or unACKed messages. Checkpointer counters did
not advance during that captured repeat, so it does not support a checkpoint-cause claim.

The load report now records wall/monotonic drift for each step and the whole run.
A discrepancy over one second invalidates the report, clears its capacity knee,
marks its step verdicts invalid and makes the command exit nonzero after saving the
raw evidence. This also checks pauses during drain. Positive and negative drift,
large discontinuities and ordinary small jitter have deterministic regressions.
The original checker accepted such windows; `clock-before.log` records the failing
regression and `clock-after.log` its focused pass.

Artifacts: `load-lock-probe2.json`, `remaining-locks2.jsonl`, `load-repeat.json`,
`io-before.jsonl`, `io-after.jsonl`, and the clock regression logs in `.run/qa-recovery/`.
Earlier capacity observations remain retained; high-rate consistency is still open
until a timing-valid rerun establishes it. Normal 1,000-user and real chaos workloads
passed as recorded above.

## Bounded outbox completion batching (2026-10-25)

The remaining write path performed one standalone outbox-delete transaction per
successful fast-path delivery. A regression measured **100 separate pool acquisitions
for 100 completions** before batching. The new direct-core completion worker flushes
up to 128 hints per steady-state transaction or every 10ms. Its queue holds at most 1,024 hints;
overflow uses the original synchronous delete. Shutdown drains accepted hints before
closing the store, with the bounded remaining queue gathered into one final delete that can
exceed 128 hints. Failed cleanup leaves the durable outbox rows for ordinary recovery.
Message transactions, fencing and commit-before-ACK are unchanged. Kafka pumps retain
their existing cleanup path.

Real-database tests cover batching, preservation of an uncompleted row and another
conversation's row, cancellation, idempotent close, concurrent enqueue/close, pool
failure and bounded-queue overflow. The batching regression failed before implementation;
focused race tests passed afterward.

The first timing-checked comparison passed 700/1,000 messages/s at **40.0 / 116.8ms ACK
p99**; 1,000 messages/s delivery p99 was **122ms**. All **34,000** sends and **136,000**
deliveries were preserved, with zero duplicates, backlog or reconnects. Whole-run clock
drift was **0.2ms**, within the one-second validity threshold. This is a first comparison;
repeat and end-to-end validation are still required before treating it as a stable limit.
Evidence: `batch-before.log`, `batch-complete.log`, `load-batched-first.json` and its log.
