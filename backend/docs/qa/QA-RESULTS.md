# QA results: backend + DeskFlow

> **Latest continuation:** Docker/socket/package access was restored. Full server race
> and E2E gates, all 1,834 DeskFlow tests, packaged/live Electron, and the fresh healthy
> 1,000-user run passed. Real chaos still fails media upload availability; fleet recovery
> latency remains informational. Four additional fixes are committed locally; nothing pushed.
> See the [HTML report](QA-REPORT-2026-10-24.html) and
> [continuation evidence](QA-CONTINUATION-2026-10-24.md).
> The sections below record the earlier restricted session.

Date: 2026-10-24. Plan: [QA-PLAN.md](QA-PLAN.md).

**Status: incomplete.** The saved healthy 1000-user run meets the server SLOs, and the
expanded DeskFlow stress tests pass. Review found and fixed two cursor resource/lifecycle
defects and incomplete DeskFlow ACK sampling. The fleet ACK percentile needs remeasurement.
A real chaos rerun and live/Electron end-to-end tests are still required. This is not a
release sign-off. See [security review and fixes](SECURITY-REVIEW-2026-10-24.md).

## Versions and evidence

- Server baseline: `zl-m7-handbook`, `07275e6`.
- DeskFlow baseline: `qa-1000-users`, `de5ab4a`.
- Continuation fixes, committed locally: server `501103e` (cursor bounds/cancellation),
  `f70bd44` (fleet report validation), DeskFlow `d480737` (complete ACK sampling).
- Earlier work and fixes: [HANDOFF-2026-10-24.md](HANDOFF-2026-10-24.md).
- Healthy-run evidence inspected during this continuation: `.run/qa/sim.json`, run `c48d6`,
  started `2026-10-24T12:29:13+07:00`, and `.run/qa/sim.log`.
- Raw `.run/` artifacts are local and ignored by Git. The tables below preserve the results.

## Checks performed during this continuation

| Check | Result | Evidence / limitation |
|---|---|---|
| Server `go vet ./...` | PASS | `.run/qa/vet-continuation.log`, exit 0 |
| Server vet and all-package test compilation after fixes | PASS | Writable `GOCACHE=/private/tmp/zalo-qa-go-cache`; `.run/qa/vet-after-fixes.log` and `.run/qa/compile-final.log`. Compilation used `-race -run '^$'`; it does not count as running the service tests |
| Server race tests: breaker, E2EE, protocol, ring, trace | PASS | `go test -p 1 -race -count=1` on these five packages; `.run/qa/unit-continuation.log` |
| Sim graph, parsing, statistics, log audit, counters, SLO judge, cursors/dedupe, receipts, chaos parser/judge | PASS | Selected service-independent tests, race enabled; `.run/qa/sim-unit-continuation.log` |
| Cursor resource/lifecycle regressions and adjacent unit checks | PASS after fix | Race enabled; `.run/qa/cursor-security-before.log` reproduces both original defects; `.run/qa/cursor-security-after.log` verifies bounded queues, coalescing at capacity, closed sessions and in-flight cancellation |
| Fleet report validation | PASS after fix | 11 report cases plus adjacent sim tests, race enabled; `.run/qa/fleet-report-before.log` / `fleet-report-after.log` |
| Server authentication unit tests | PASS | Race enabled; `.run/qa/auth-security.log` |
| DeskFlow focused security checks | PASS | 24 files, 385 tests; `.run/qa/deskflow-security-focused.log` |
| DeskFlow lint | PASS | `pnpm lint` |
| DeskFlow TypeScript checks | PASS | `pnpm typecheck`, all three configurations |
| DeskFlow unit/component/contract/web suite | BLOCKED / partial pass | 110 files and 1796 tests passed; 2 files and 33 tests failed, with 33 uncaught `listen EPERM` errors opening `127.0.0.1` test servers |
| DeskFlow suite after ACK fix, excluding the two blocked network files | PASS, partial scope | Lint/typecheck passed again; 111 files and 1800 tests passed, including four new ACK metrics tests. The 33 network tests remain unverified |
| DeskFlow standard stress | PASS | 4 files, 67 tests, 4.28s; `.run/qa/deskflow-stress-continuation.log` |
| DeskFlow expanded engine stress | PASS | `STRESS_SEEDS=300 pnpm stress`: 4 files, 327 tests, 11.22s; `.run/qa/deskflow-stress-300.log` |
| DeskFlow expanded real DAL stress | PASS | `STRESS_DAL_SEEDS=300 pnpm exec vitest run --config vitest.stress.config.ts tests/stress/chat-dal.stress.ts`: 300 tests, 40.04s; `.run/qa/deskflow-stress-dal300.log` |
| DeskFlow standard stress after ACK fix | PASS | 4 files, 67 tests, 6.57s |
| 1000-user chaos | BLOCKED before workload | `scripts/qa.sh chaos`, exit 1; Docker socket denied and Postgres dial returned `operation not permitted`; `.run/qa/chaos.log` |
| Server E2E | BLOCKED before tests | `scripts/e2e.sh --fg`, exit 1 at Docker prerequisite; it did not reach the Go E2E cases |
| DeskFlow package prerequisite | FAILED before Electron tests | `pnpm package` built the production Vite bundles, then Forge failed copying the application with `TypeError: fetch failed`; `.run/qa/deskflow-package-continuation.log` |
| Live interop / server-clock lab / Electron E2E | NOT RUN | Need working local services and a packaged application; demo shutdown also needs process access |

The failed unit files are `tests/unit/chat-client.test.ts` (13 tests) and
`tests/unit/media-client.test.ts` (20 tests). Their fake servers cannot listen in this
session, so setup waits time out before exercising the clients. These results do not
establish a product regression, and must be rerun without the socket restriction.

The expanded engine suite exercises 300 deterministic chaotic-server seeds, each with
3000 simulation steps, and a separate 50,000-message history with sequence holes.
The real DAL suite exercises refused writes, crash/restart windows and durable cursors
over 300 seeds, each with 600 simulation steps. Other stress cases cover 1000 overlapping
saves, 20,000 mixed IPC calls, one million IDs, 12 concurrent writers, 500 concurrent
note writes, and 400 edits/deletes during index rebuilds. These are test workloads,
not measurements of 1000 simultaneous network users.

## Saved healthy 1000-user run

This is inspected evidence from before the continuation, not a new load run. The graph
contains 3000 one-to-one chats, 111 groups including a 200-member group, and 20 real
DeskFlow runtimes among 1000 users. The old load generator judged every SLO passing,
but review subsequently invalidated the fleet ACK latency sample population.

| User-visible metric | Target | Measured p99 |
|---|---|---|
| Connect | ≤ 1s | 5ms |
| ACK, normal / peak | ≤ 300ms / 500ms | 29ms / 65ms |
| Message on screen, normal / peak | ≤ 500ms / 1s | 34ms / 85ms |
| Catch-up after reconnect / storm | ≤ 2s | 32ms / 45ms |
| Seen receipt | ≤ 1s | 56ms |
| Recall | ≤ 1s | 144ms |
| 256 KiB upload | ≤ 2s | 119ms |
| DeskFlow ACK / database arrival | ≤ 500ms / 1s | ACK invalid: only 4 samples; database 66ms |

- All 16,435 simulated sends ACKed; zero failed sends and zero ACKs missing from the Log.
- Zero of 197,182 owed deliveries missing at drain; zero unreachable messages.
- One server redelivery was dropped by sequence deduplication; zero displayed duplicates.
- All 342 recipient media reads succeeded; zero full-outbox socket cuts.
- Node log audit: 1892 INFO lines, zero ERROR lines, zero panics and zero data races.
- DeskFlow: 322 sends, zero refused or unACKed sends; all 6275 owed history entries present,
  zero duplicates, and no WARN/ERROR log events. Its ACK percentile used only 4 samples
  because fast ACKs were dropped by the collector; this was fixed with a regression
  test and incomplete populations now fail validation. The old ACK percentile is invalid.
  The send/history totals remain separate correctness checks.
- Nonzero `breaker_open` is expected because the demo advertises absent `core-3`.
- Receipt load shedding occurred (2920 + 2880 events) while the measured receipt p99
  remained within target. This local direct-mode run is not Kafka capacity evidence.

## Chaos evidence that must not be counted as passing

The earlier `.run/qa/chaos.json` is run `c4a13` at `12:34:30+07:00`. The handoff says its
process kills hit stale PIDs, so it does not establish recovery from a CS/core crash.
The failed continuation did not replace that JSON. A passing old JSON beside a failing
new log is not evidence of a successful rerun.

The fix at `07275e6` resolves running demo processes and makes a failed chaos command
fail the sim. The new race-enabled `TestJudgeUnderChaos` check passed here, but only a
real rerun can validate C-1 through C-4.

## Coverage and remaining work

The handoff reports server command coverage 78.9%, relay coverage 92.9%, and DeskFlow
function coverage 86.9%. The saved server `.run/qa-cover.out` and
`.run/qa-uncovered.txt` still contain the older command/relay coverage, so they cannot
be used as an up-to-date inventory. Regenerate the full profile with services enabled.
DeskFlow's saved `coverage/coverage-summary.json` reports 1344/1546 functions (86.93%);
this continuation did not regenerate coverage. Its unexecuted functions are mostly
Electron main/preload wiring, plus two renderer-hook callbacks and one port-client
callback. They remain coverage gaps until verified; the unit suite alone does not
establish that every function is tested.

With Docker, loopback sockets and package downloads available, run the following from
`backend`, serially. Fix any real failing assertion with a reproducing test, then
rerun the affected stage and required gates.

```sh
scripts/qa.sh chaos
scripts/qa.sh gate deskflow e2e live sim chaos
scripts/demo.sh down
scripts/qa.sh electron
```

For the opt-in live Electron spec, restart healthy infrastructure after server E2E
finishes and use `DESKFLOW_LIVE_ZALO=1` as described in DeskFlow's tests. Do not overlap
the server E2E drills, load tests, or packaged Electron runs. Also run `pnpm lab:zl-ids`
against the demo for I-8, record the S-Z1 load knee, SLO histogram/burn-rate and audit
verification evidence (L-3/L-5), and regenerate coverage. None of these remaining
checks is inferred to pass from the healthy sim.
