# QA continuation: service access restored

Date: 2026-10-24. Baselines: backend `zl-m7-handbook` at `05b46c3`;
DeskFlow `qa-1000-users` at `d480737`. Both trees were clean at entry. No changes pushed.

This session has Docker, loopback sockets and package access. Earlier EPERM results
remain historical limitations, not current product failures. The earlier reports remain
useful background; this continuation records fresh evidence.

## Fixes reproduced before changing behavior

- **LOG-1 — rotation replay skipped the file-size check.** The full DeskFlow suite
  found a 152-byte file against a 100-byte limit. A deterministic 30-record burst
  reproduced a 1,056-byte file. The rotation callback appended its whole queue directly;
  replay now uses the same admission/rotation path as incoming records. The new test
  checks file limits, ordering and retention of all 30 records with enough retained files.
  Evidence: `.run/qa/log-rotation-before.log`, `log-rotation-after.log`.
- **QA-1 — isolated E2E inherited the demo replica.** `qa.sh` exports
  `CHAT_PG_REPLICA` for the service gate; E2E child cores inherited that URL while their
  primary used `chat_e2e`. SYNC could read unrelated demo rows. `env` in the E2E harness
  now clears the replica setting. `TestEnvDoesNotUseDemoReplica` failed before and passed
  after. Evidence: `.run/qa/e2e-replica-before.log`, `e2e-replica-after.log`.
- **QA-2 — live lab exceeded the renderer-port safety limit.** It submitted 120 requests
  concurrently through a port capped at 64. Four independent conversation producers now
  await each local reply; all 120 network sends and the assertion that the server returned
  protocol-v1 `retry` remain. The six-case lab failed before and passed after.
- **QA-3 — status SIGPIPE triggered duplicate startup; sleep hid startup failure.**
  `demo.sh status | grep -q` returned 141 under `pipefail` when status kept writing after
  its first matching line. `demo_up` tried to start an already running demo, then its final
  sleep masked the failure. It now consumes all status output and returns startup failure.
  `TestQADemoStartup` reproduces both failures with shell fixtures and passes after the
  fix. Evidence: `.run/qa/demo-startup-before.log`, `demo-startup-after.log`.

The initial long-running QA wrapper was edited while active; its already-read function
body retained the old startup behavior, and its final script read hit an offset/syntax
error. Individual stage logs preserve their outcomes. A subsequent fresh invocation uses
the corrected script; `bash -n scripts/qa.sh` also passes. Do not treat the interrupted
wrapper's exit as a product assertion or a complete final gate.

## Fresh gate and coverage

- `go vet ./...` passed.
- `go test -p 1 -race -count=1 -v -coverprofile=.run/qa-cover-final.out ./...`
  passed: 418 top-level tests; no failed or skipped tests. Postgres, Redis, Kafka,
  replica and etcd variables were set and their containers healthy.
- Server statement coverage: **82.6% overall**, command package **80.0%**, relay **92.9%**.
- DeskFlow: lint, all three TypeScript configurations, **1,834 tests in 113 files**,
  and **67 stress tests** passed after the fixes. All 33 formerly socket-blocked tests ran.
- Fresh DeskFlow V8 coverage: statements **90.85% (6348/6987)**, branches
  **88.88% (3103/3491)**, functions **86.94% (1345/1547)**, lines **92.20% (5475/5938)**.
- The earlier 300-seed engine and DAL stress results remain historical evidence;
  they were not rerun or counted as simultaneous network users here.

Fresh server artifacts: `.run/qa/gate-final.log`, `vet-final.log`, `coverage-final.txt`,
`uncovered-final.txt`, and `.run/qa-cover-final.out`. DeskFlow coverage lives in
`deskflow/coverage/` and was generated using `pnpm exec vitest run --coverage`.

The server profile lists 22 zero-covered functions. Ten are in `internal/testenv`:
per-package coverage does not instrument them when other packages call the helpers.
The other twelve are `main`, `runSim`, `SampleMachine`, `sampleMachine`, simulator
`Print`, `countErr`, `errorf`, `chaos`, `startDeskFlow`, `sendFile`, `onError`, and `openFile`.
Their CLI/load/chaos paths run in separate live processes and are not included in this
package-test profile. That is a measurement boundary, not a claim of 100% coverage.
Electron-only wiring also remains outside the unit coverage claim.

## First fresh network runs: retained failures

These were run with the wider Docker stack active, before restarting the wrapper with
its startup fix. Evidence is preserved in `.run/qa-continuation-20261024/first-run/`.

Healthy run `c5d30`, 1,000 users / 20 DeskFlow runtimes:

- Failed SLOs: normal ACK **787ms** (target 300ms), normal delivery **507ms** (500ms),
  recall **1469ms** (1000ms), DeskFlow ACK **567ms** (500ms).
- Correctness passed: **16,517** Go ACKs; **194,842** owed deliveries; zero missing,
  zero lost, zero unACKed sends; no outbox backlog.
- Fleet sampling is now complete: **290 sends / 290 ACK samples**, no refused or
  unACKed sends; all **6,150** owed history entries present; zero displayed duplicates.
- A 30-second CS histogram measured **739 events**, **697 within 500ms**, SLI **0.9432**,
  burn **56.8×**. It correctly paged; command exit 0 is not a passing SLO verdict.
- One Kafka broker sampled near **195% CPU** during the direct-mode workload. Contention
  may have contributed, but this is not a proven root cause. The failed run is not discarded.

Real chaos run `c5e6c`, 1,000 users / 20 DeskFlow runtimes:

- All **four** kill/start commands took effect: CS down for eight seconds, core down
  for ten seconds, plus the reconnect storm.
- Failed peak delivery p99: **14,027ms** against the **10,000ms** chaos budget.
- One of **340** recipient media-read attempts failed. `openFile` retries one pinned
  core ten times at 300ms intervals; this does not cover a ten-second core outage.
  **Eleven upload attempts** also failed while the core was down.
- Correctness passed: **16,783** Go ACKs; **207,888** owed deliveries; zero missing,
  zero lost, zero unACKed sends. **1,454** redeliveries were deduplicated by simulated
  clients; they are not displayed duplicates.
- Fleet history complete; fleet ACK/database p99 **17,153 / 15,538ms**. The current
  chaos judge treats these fleet latencies as informational, so its green rows are
  not evidence that the healthy fleet latency targets held.
- Node audit: **21 ERROR lines** (send cancellations during outages), no panics/races.
  The chaos wrapper permits up to one million ERROR lines; its green error-budget row
  does not establish O-7's healthy zero-error promise.

These are local **direct fan-out, auth-disabled** measurements. They establish neither
Kafka capacity nor authenticated deployment capacity. Passing auth/TLS/membership tests
is a separate functional assurance claim.

## Corrected full E2E rerun

`scripts/qa.sh deskflow e2e` passed. The E2E suite passed **31 top-level tests**
with no failures or skips, including all Kafka drills and the six-case DeskFlow live
lab. Runtime: **525.646s** inside Go; the stage wrapper includes infrastructure startup.
The full DeskFlow gate passed again before this run. Evidence: `.run/qa/e2e.log`,
`.run/qa/deskflow.log`. The earlier three E2E failures are resolved by the harness fixes.

## Fresh direct-mode comparison: healthy pass

Stopped the unused Kafka brokers/UI after their drills completed; kept Postgres, Redis,
replica and etcd available. No builds, other tests or packaged Electron runs overlapped
the workload. The fixed startup check reused healthy nodes without duplicate startup.

Run **c6369**, 1,000 users / 20 runtimes, passed every SLO and correctness check:

- Normal/peak ACK p99: **87 / 37ms**; normal/peak delivery p99: **101 / 41ms**.
- Reconnect/storm catch-up: **77 / 35ms**; receipt **57ms**; recall **97ms**; upload **83ms**.
- **16,300** Go ACKs; **199,005** owed deliveries; zero missing/lost/unACKed messages.
- **334/334** recipient media reads; two redeliveries deduplicated; zero full-outbox cuts.
- DeskFlow ACK/database p99: **58 / 49ms**; **284 sends / 284 ACK samples**;
  all **6284** owed history entries present; zero duplicates/refusals/unACKed sends.
- Zero ERROR log lines, panics or races.
- Fresh 30-second server histogram: **752/752** ACKs within 500ms, SLI **1.0000**,
  burn **0.0×**, histogram p99 **≤50ms** (`.run/qa/slo-isolated.log`).

This comparison supports direct-mode capacity under the stated local conditions. It
does not erase the earlier contention result or establish its root cause. The raw reports
are `.run/qa/sim.json` and `sim.log`; the first run is archived separately.

## Fresh direct-mode comparison: real chaos remains failing

Run **c6477**, 1,000 users / 20 runtimes, confirmed all four kill/start commands.
Kafka remained stopped, and no builds/tests overlapped the workload.

- Peak ACK/delivery p99 **3003 / 5290ms**, within the 10-second server chaos budget.
- **16,636** Go ACKs; **205,507** owed deliveries; zero missing/lost/unACKed messages;
  four redeliveries deduplicated. Zero node ERROR lines, panics, races or full-outbox cuts.
- All **430 recipient media reads** succeeded, but **eight upload attempts failed**
  with connection refused to the killed core. `sendFile` pins an upload to one core
  and does not fail over the whole upload. The media gate correctly remains **FAIL**.
- The judge prints “0 failed of 430” while failing that row: its display counts only
  reads, but its predicate also includes uploads. Read the raw counts and errors;
  this is not a contradictory assertion or a passing media result.
- Fleet **287 sends / 287 ACK samples**, complete history, no duplicates,
  refusals or unACKed sends. Fleet ACK/database p99 **17,932 / 15,937ms** remain
  informational under the current chaos judge, not passing healthy latency targets.

The second run narrows the remaining repeatable failure to media upload availability
under the core outage; it does not invalidate the earlier contended recovery failure.
Evidence: `.run/qa/chaos.json`, `chaos.log`; first-run artifacts retained separately.

## Step load, clock IDs and audit chain

`bin/chat load --users 1000 --conv-size 5 --steps 300,500,700,1000,1400 --step 20s`:

| Rate (messages/s) | ACK p99 | Delivery p99 | Result |
|---|---|---|---|
| 300 | 20ms | 22ms | PASS |
| 500 | 36ms | 41ms | PASS |
| 700 | 31ms | 33ms | PASS |
| 1000 | 516ms | 518ms | FAIL: ACK target 500ms |
| 1400 | — | — | NOT RUN: stopped after first failed step |

Highest passing tested step: **700 messages/s**. Steps lasted 20 seconds; this is a
local, workload-specific knee, not a production maximum. All **50,000** sends ACKed;
all **200,000** owed deliveries arrived live; zero lost/unACKed/failed messages,
zero duplicates, no backlog or reconnects. The command exits 0 for correctness despite
a failed latency step; the per-step verdict is the relevant capacity evidence.
Postgres sampled at about 242% CPU during the failing step.

`pnpm lab:zl-ids` passed its live server-clock / persisted-ID rollback case (1 test).
`bin/chat audit verify` passed: **5,940 rows**, head
`ff606922e55dfb8fdac37135f56024026036a5c2ea29077c8f079a57d460ed04`.
Evidence: `.run/qa/load-knee.json`, `load-knee.log`, `ids.log`, `audit.log`.

A first load invocation exited before workload because the preceding tool session's
demo processes had ended. The recorded step-load result above followed an explicit
demo restart and kept all dependent stages inside the same long-running session.

## Packaged Electron: passed

`pnpm e2e` packaged successfully and passed **61 tests** in **1.4 minutes**. Its six
skips are the opt-in live-server cases. With healthy infrastructure restarted,
`DESKFLOW_LIVE_CHAT=1 pnpm exec playwright test tests/e2e/live-chat.spec.ts` passed
**all six** in **17.5s**, leaving no unexecuted live case from the standard run.
Both commands ran as background jobs, serially, and did not overlap server drills or load.

The packaged checks exercise hardening/security, DB/chat crashes, encrypted storage,
identity isolation, migration, file/path controls, renderer/port boundaries, offline
outbox replay, send-stage log sanitization, rate limiting and removed-member behavior.
Evidence: `.run/qa/electron.log`, `electron-live.log`, `final-stage-exits.txt`.
Demo nodes and test infrastructure started by the final stage were shut down afterward.

## Local commits and disposition

- DeskFlow `da004be`: rotation replay bound and deterministic regression.
- DeskFlow `e151a7b`: live rate-limit lab stays inside renderer-port admission bounds.
- backend `fbe5e8d`: E2E replica isolation and regression.
- backend `e703954`: QA demo status/startup behavior and regressions.

Nothing pushed. The HTML report is [QA-REPORT-2026-10-24.html](QA-REPORT-2026-10-24.html).

**Status remains incomplete.** Functional gates, packaged/live Electron and the fresh
healthy 1,000-user run pass. Real chaos still fails media upload availability. Fleet
recovery p99 is about 18 seconds and remains informational in the current judge. The
earlier contended latency/recovery failures remain evidence; authenticated and Kafka
capacity and the uncovered-function inventory remain outside the passing claims.
