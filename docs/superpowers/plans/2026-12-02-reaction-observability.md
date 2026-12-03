# Reaction Observability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make every reaction tap traceable from tap to applied row to SIGNAL to pull to paint, save it per run, and show it live, so the OKR report can show lost = 0, doubled = 0 and where the time goes.

**Architecture:** Test-only observation (dev and harness runs; off in packaged builds). Approach A from the "Reaction Log Plan" artifact: one JSON event stream with a shared envelope. The backend adds expvar counters, a commit time on the wire and one summary line per REACT batch and per pull. The client logs action and sync events through the existing logger. A small Node collector writes one NDJSON file per `run_id`, streams SSE to a live page and serves `/metrics`. Grafana, Prometheus, Loki and Alloy run in their own compose file.

**Tech Stack:** Go stdlib (`expvar`, `log/slog`), TypeScript (vitest, Playwright, zod), Node `http` (collector), Docker Compose (Grafana, Prometheus, Loki, Alloy).

**Spec:** `reports/Chat reaction observability logs.md` (repo root of the react-pull worktree) and the artifact https://claude.ai/artifact/69JhsC2CCQvS9sqdQhuuUA (sections "Next steps", "Live tool", "Approach A").

**Base:** stacked on draft PR #239 (`react-pull/7-okr-harness`). Each task below is one branch and one stacked draft PR: `react-pull/8-…` on top of #239, `react-pull/9-…` on 8, and so on.

## Global Constraints

- Scope: test-only. Client events go out only when `CHAT_OBSERVE=1` (desktop env) or `?observe=1` (web) is set. The harness sets them, and a packaged build never does.
- No new Go dependency. Metrics stay expvar. The Prometheus endpoint is a hand-written stdlib text exporter.
- No tracing backend (no OTel, no Tempo). Trace ids go in log lines only (`internal/platform/observability/trace` doc).
- Protocol stays v10. Wire additions are optional `omitempty` fields only. Frame numbers don't change. The existing golden strings in `compatibility_test.go` must pass unchanged.
- No database change. `react_ops.created_at` already exists, and the commit time is server wall-clock ms after the transaction commits.
- Privacy: never log message text or file names. Log user ids hashed (`user_hash` = first 12 hex of sha256(user)), plus kinds, lengths and ids.
- The envelope fields (verbatim from the spec): `event_id, ts_client, ts_server, trace_id, op_id, attempt, conv_id, msg_id, user_hash, device_id, session_id, app_version, proto_version, schema_version, run_id`. `op_id` = `client_react_id`. `schema_version` = 1.
- Correlation rule (a decision made in this plan): **`(msg, rev)` identifies a commit exactly**, so tap → ACK (`msgs[].rev`) → SIGNAL item → pull joins on `client_react_id` and then `(msg, rev)`. No trace id goes on SIGNAL.
- Repo rules: no `git stash` / `reset --hard` / `checkout .`. Preserve the 62 dirty files now in the worktree and commit only the files each task names. Use `set -o pipefail` when piping test output. Run Go tests with `-p 1` against the test DB (`set -a; . <main checkout>/backend/.env; set +a`).

## Review Focus

1. **Older peer, newer field:** a client without the new zod fields gets an ACK or SIGNAL carrying `server_ts`/`commit_ms`. The parse must still succeed (zod object not `.strict()`). Test in Task 2.
2. **Merged SIGNAL:** the throttle merges two items for the same msg. The merged item keeps the newest `rev` **and that rev's `commit_ms`**, never the older one. Test in Task 2.
3. **Observation off:** with `CHAT_OBSERVE` unset, the client writes no `react.*` line at info level and the collector is not contacted (no failed fetches in the console). Test in Task 4.
4. **Collector down mid-run:** the app keeps working. Events are dropped with one warn line, not retried forever and not buffered without bound (cap 5,000). Test in Task 5.
5. **Run id reuse:** two runs on the same minute must not overwrite each other's `runs/<run_id>/`. `run_id` = ISO time plus 4 random hex. Test in Task 1.

---

### Task 1: Harness saves numbers and series per run (no product change)

Branch `react-pull/8-okr-series` on #239.

**Files:**
- Modify: `frontend/tests/helpers/reaction/report.ts` (`Check`, `recordCheck`, `reportDir`)
- Create: `frontend/tests/helpers/reaction/series.ts`
- Modify: `frontend/scripts/okr/common.sh` (export `OKR_RUN_ID`, `KR1_DIR`)
- Modify: `frontend/tests/e2e/reaction/live-sync.spec.ts`, `live-spam.spec.ts`, `live-o2o-catchup.spec.ts`, `live-animation-noise.spec.ts` (call `recordSeries` where they now `console.log` `[okr …]` lines)
- Test: `frontend/tests/unit/reaction/report.test.ts`, `frontend/tests/unit/reaction/series.test.ts`

**Interfaces:**
- Produces: `interface Check { …; value?: number; unit?: string; samples?: number }` (the existing `measured` prose stays). `runId(): string` returns `process.env.OKR_RUN_ID` or creates `YYYY-MM-DDTHH-MM-SS-<4hex>`. `reportDir()` returns `.run/okr-runs/<runId>/checks`. `recordSeries(name: string, rows: readonly object[]): void` writes `.run/okr-runs/<runId>/series/<name>.ndjson`. `.run/kr1` becomes a symlink to the latest run's `checks`, so existing readers keep working.

- [ ] **Step 1: Write the failing tests.** `series.test.ts`: `recordSeries('kr3-legs', [{msg:1,send_ms:10}])` writes one NDJSON line under `OKR_RUN_ID`. Two calls append. Two `runId()` calls with no env give different ids. `report.test.ts`: `recordCheck({…, value: 556, unit: 'ms', samples: 72})` round-trips `value`, `unit` and `samples`.
- [ ] **Step 2: Run** `cd frontend && pnpm vitest run tests/unit/reaction` and expect FAIL (no `series.ts`).
- [ ] **Step 3: Implement** `series.ts` (standalone, no relative imports, erasable TS, like `report.ts`) and the `report.ts` changes. In `common.sh`, export `OKR_RUN_ID` once per `all.sh` run and update the `.run/kr1` symlink at the end.
- [ ] **Step 4: Wire the specs.** Replace `[okr 3 legs]`, `[okr 3 trace]` and `[okr 2] page total over time` console lines with `recordSeries('kr3-legs'|'kr3-trace'|'kr2-totals', rows)`. In the live helpers, write proxy frames (with `client_react_id`) and the per-device pull traces as `proxy-frames` and `pull-trace`. Each existing `recordCheck` gets `value`/`unit`/`samples`.
- [ ] **Step 5: Verify.** Unit tests PASS. Then `bash scripts/okr/kr3-sync.sh` and check that `.run/okr-runs/<id>/series/kr3-legs.ndjson` has ≥ 72 lines and `.run/kr1/sync--*.json` has a numeric `value`.
- [ ] **Step 6: Commit** `test(okr): save numbers and series per run_id`

### Task 2: Commit time on the wire and REACT counters (backend)

Branch `react-pull/9-react-metrics`.

**Files:**
- Modify: `backend/internal/contract/proto/frames.go` (`ReactAckBatchMsg.ServerTs int64 json:"server_ts,omitempty"`, `ReactSignalItem.CommitMs int64 json:"commit_ms,omitempty"`)
- Modify: `backend/internal/domain/chat/update.go` (`ReactSignalItem.CommitMs int64`)
- Modify: `backend/internal/core/application/reaction/service.go:123` (set `CommitMs: s.now().UnixMilli()` after each message's transaction; `BatchResult.ServerTs int64`)
- Modify: `backend/internal/core/adapters/http/chat/frames.go` (`ReactAckBatchToContract` copies `ServerTs`)
- Modify: `backend/internal/core/adapters/redis/publisher.go:45` (copy `CommitMs`)
- Modify: `backend/internal/cs/adapters/tcp/react_signal.go` (`mergeSignals` keeps the newest rev's `CommitMs`; count sent/merged/dropped)
- Modify: `backend/internal/cs/adapters/tcp/server.go:625-668` (bucket counters, ack-status counter, latency)
- Modify: `backend/internal/core/adapters/http/chat/reacts.go:112` (`handlePull` counters)
- Modify: `backend/internal/platform/observability/metrics/metrics.go`, `histogram.go`
- Modify: `frontend/src/chat/adapters/server/protocol.ts` (optional `server_ts`, `commit_ms`)
- Modify: `docs/` protocol spec for v10 (one note: "additive optional fields, no version bump")
- Test: `backend/internal/contract/proto/compatibility_test.go`, `backend/internal/cs/adapters/tcp/react_signal_test.go`, `backend/internal/platform/observability/metrics/metrics_test.go`, frontend protocol test

**Interfaces:**
- Produces (metrics package):
  - `ReactAcks = expvar.NewMap("react_acks")`, keyed by status `OK|RATE_LIMITED|RETRY|error`
  - `ReactRateLimited = expvar.NewMap("react_rate_limited")`, keyed by `device|account|core`
  - `ReactSignalsSent`, `ReactSignalsMerged`, `ReactSignalsDropped` = `expvar.NewInt("react_signals_sent"|"react_signals_merged"|"react_signals_dropped")`
  - `ReactPulls = expvar.NewMap("react_pulls")`, keyed by status; `ReactPullBytes = expvar.NewInt("react_pull_bytes")`
  - `ReactAckLatency = NewHistogram("react_ack_ms")` (CS: REACT read → ACK queued); `ReactPullLatency = NewHistogram("react_pull_ms")` (core handler)
- Produces (wire): `server_ts` on REACT_ACK_BATCH, `commit_ms` on each REACT_SIGNAL item, both Unix ms of the core's clock after commit.
- `metrics.RateLimited` keeps counting REACT limits too, so `chat slo` doesn't change.

- [ ] **Step 1: Write the failing tests.**
  - `compatibility_test.go`: new row `{"react ack batch with server_ts", 31, &proto.ReactAckBatchMsg{}, `{"conv":7,"ids":["t-1"],"status":"OK","server_ts":1764633600000,"msgs":[{"msg":3,"rev":5,"counts":{},"mine":[]}]}`}` and a signal row with `"commit_ms":1764633600000`. Existing rows unchanged.
  - `react_signal_test.go`: `TestMergeKeepsNewestCommit`: merging `{msg 3, rev 4, commit_ms 100}` then `{msg 3, rev 5, commit_ms 200}` gives one item with rev 5 and commit_ms 200, and `ReactSignalsMerged` grows by 1. `TestDroppedSignalCounted`: a full outbox makes `ReactSignalsDropped` grow by 1.
  - `server_test.go` (CS): a device bucket over budget with the core unreachable gives `react_rate_limited["device"]` +1 and `react_acks["RATE_LIMITED"]` +1.
  - frontend `protocol` test: zod parses an ACK with `server_ts` and one without.
- [ ] **Step 2: Run** `go test -p 1 ./internal/contract/proto ./internal/cs/adapters/tcp ./internal/platform/observability/...` and expect FAIL.
- [ ] **Step 3: Implement.** Bucket attribution in `reactBatch`: `TakeN` false → `device`; account `Take` false → `account`; core reply `RATE_LIMITED` with `over == 0` → `core`. Count `ReactSignalsSent` when `enqueueDroppable` returns true and `ReactSignalsDropped` when it returns false, at all three call sites in `react_signal.go`.
- [ ] **Step 4: Run** the full backend suite: `go vet ./... && go test -p 1 -race ./... 2>&1 | tee /tmp/…; echo "${PIPESTATUS[0]}"`, expecting exit 0. Also `cd frontend && pnpm test:reaction`. List any skips in the report.
- [ ] **Step 5: Commit** `feat(react): commit time on ACK and SIGNAL, REACT counters on /debug/vars`

### Task 3: One summary line per REACT batch and per pull

Branch `react-pull/10-react-lines`.

**Files:**
- Modify: `backend/internal/cs/adapters/tcp/server.go` (`reactBatch`), `backend/internal/core/adapters/http/chat/frames.go` (`handleReactBatch`), `backend/internal/core/adapters/http/chat/reacts.go` (`handlePull`)
- Test: `backend/internal/cs/adapters/tcp/react_line_test.go`, `backend/internal/core/adapters/http/chat/react_line_test.go`

**Interfaces:**
- Produces log lines (slog keys are fixed, because Loki queries and the collector parse them):
  - CS `react.batch`: `trace_id, conv, ops (comma-joined client_react_ids, cut at 20 then "+N"), batch_n, status, bucket ("" if none), retry_after_ms, core_ms, total_ms`
  - core `react.applied`: `trace_id, conv, batch_n, status, msgs (msg:rev pairs), rejected, signals_enqueued, server_ts, db_ms`
  - core `react.pull`: `trace_id, user_hash, msgs_asked, msgs_answered, bytes, status, ms`
- Level: INFO when status ≠ OK, DEBUG when OK. The harness sets `CHAT_LOG=debug` (edit `scripts/test-live.sh` in this task).

- [ ] **Step 1: Write failing tests.** Capture slog into a buffer through `slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug})))`, restored with `t.Cleanup`. Assert one `react.batch` record with `batch_n=3`, `bucket="device"` and a `trace_id` of 32 hex characters, and that the core's `react.applied` carries the same `trace_id` (the core restores it from the header).
- [ ] **Step 2: Run them and expect FAIL.**
- [ ] **Step 3: Implement** with `slog.Log(ctx, level, "react.batch", …)`. `trace_id` = `trace.ID(trace.From(ctx))`. `user_hash` uses a helper `observability.UserHash(user string) string` (new, in `internal/platform/observability/userhash.go`).
- [ ] **Step 4: Verify** with the package tests, then one live run: `grep <trace_id> .run/live/*.log` shows the CS `react.batch` and the core `react.applied` for the same batch.
- [ ] **Step 5: Commit** `feat(react): one log line per REACT batch and per pull, keyed by trace id`

### Task 4: Client action and sync events

Branch `react-pull/11-client-events`.

**Files:**
- Create: `frontend/src/shared/observe/event.ts` (envelope type + `makeEvent`)
- Create: `frontend/src/chat/application/react-observe.ts` (`ReactObserver`)
- Modify: `frontend/src/renderer/features/chat/application/react-lane.ts` (tap, coalesced, sent, acked, resend)
- Modify: `frontend/src/chat/application/react-pull.ts` (pull_start/end, verify)
- Modify: `frontend/src/chat/application/react-sync-schedule.ts` (signal_recv, signal_skipped, converged)
- Modify: `frontend/src/chat/session-wiring.ts`, `frontend/src/chat/browser-runtime.ts` (build the observer only when observing is on)
- Test: `frontend/tests/unit/reaction/react-observe.test.ts`, plus lane/pull tests

**Interfaces:**
- Produces: `type ObserveEvent = Envelope & { event: string; [k: string]: unknown }`, and
  `interface ReactObserver { emit(event: string, fields: Record<string, unknown>): void }`. `noopObserver` is the default.
- Events and fields (spec family 1 and 2): `react.tap {op_id, msg_id, emoji_id, action, source, was_online, queue_depth}`, `react.coalesced {op_id, merged_into_op, flush_ms}` (flush_ms = the `REACT_FLUSH_MS` actually used, 500 today), `react.sent {batch_id, op_ids, n_ops, attempt}`, `react.acked {op_ids, status, revs: [msg,rev][], server_ts, retry_after_ms}`, `react.signal_recv {conv_id, msg_id, rev, commit_ms}`, `react.signal_skipped {msg_id, rev, reason: 'rev_held'|'throttled'}`, `react.pull_start/end {reason, msgs_asked, msgs_answered, bytes, status, ms}`, `react.verify {msg_id, local_rev, server_rev, match}`, `react.converged {msg_id, rev, converge_ms}` (paint time − `commit_ms`, which is only meaningful on one machine; the field `same_host: true` says so).
- `ReactLaneDeps`, `ReactPullDeps` and `ReactSyncDeps` each get an optional `observe?: ReactObserver`.
- Sink: through the existing `Logger` at debug as `chat.react_obs`, and to the collector URL in `CHAT_OBSERVE_URL` (Task 5) when set.

- [ ] **Step 1: Write failing tests.** A lane test: tap ×3 on one msg within the flush window gives 3 `react.tap`, 2 `react.coalesced`, 1 `react.sent` with `n_ops` 3, then an ACK gives `react.acked` with the same op_ids. A sync test: SIGNAL rev 5 while rev 5 is held gives `react.signal_skipped{reason:'rev_held'}` and no pull. An observe-off test: with `noopObserver` the logger sink gets no `react.` lines (Review Focus 3).
- [ ] **Step 2: Run** `pnpm vitest run tests/unit/reaction` and expect FAIL.
- [ ] **Step 3: Implement.** `event_id` = `crypto.randomUUID()`. `ts_client` = `{wall: Date.now(), mono: performance.now()}`.
- [ ] **Step 4: Verify** that `pnpm test:reaction` passes and `pnpm typecheck` is clean.
- [ ] **Step 5: Commit** `feat(react): client action and sync events behind CHAT_OBSERVE`

### Task 5: Observe collector, perf sampler and live page

Branch `react-pull/12-observe-live`.

**Files:**
- Create: `frontend/scripts/observe/collector.mjs` (Node `http`, no new deps)
- Create: `frontend/scripts/observe/live.html` (one static page, SSE client)
- Create: `frontend/src/shared/observe/sink.ts` (batching POST sink, cap 5,000, drop with one warn)
- Create: `frontend/src/renderer/observe/perf-sampler.ts` (1 Hz: FPS from rAF, long tasks, `performance.memory` when present, Event Timing for the reaction tap / send / conversation switch)
- Modify: Electron main (where `app` is ready): sample `app.getAppMetrics()` at 1 Hz. On macOS only, `ioreg -r -d 1 -c IOAccelerator` gives "Device Utilization %" every 5 s, and on failure the field is left out.
- Modify: `frontend/package.json` (`"observe": "node scripts/observe/collector.mjs"`), `frontend/scripts/okr/common.sh` (start the collector, set `CHAT_OBSERVE=1`, `CHAT_OBSERVE_URL`)
- Test: `frontend/tests/unit/observe/collector.test.ts`, `frontend/tests/unit/observe/sink.test.ts`

**Interfaces:**
- Collector: `POST /events` (NDJSON body), `GET /stream` (SSE, every event), `GET /metrics` (Prometheus text: `chat_client_fps{device}`, `chat_client_cpu_percent{device,proc}`, `chat_client_heap_mb{device}`, `chat_client_tap_to_paint_ms_bucket{le}`, `chat_client_react_queue{device,state}`, `chat_client_send_queue{device,state}`). Writes `runs/<run_id>.ndjson` under `.run/observe/`. Port `CHAT_OBSERVE_PORT`, default 7090, bound to 127.0.0.1.
- Perf event: `perf.sample {cpu?: {main,renderer,gpu,workers}, gpu_util?, mem_mb, heap_mb, fps, fps_min, long_tasks, tap_to_paint_p95, receive_p95, react_q: {pending, inflight}, send_q: {pending, cap: 50, inflight}}`.
- Action rows: `ui.click {target}`, `ui.send {kind, conv_id, len|size, draw_ms, ack_ms, client_msg_id, q}`, `ui.recv {msg_id, receive_ms}`, `ui.open_conv {conv_id, switch_ms}`. No text and no file names.
- Live page layout as in the artifact's sketch: device picker, CPU/MEM/FPS/latency strip, queue and limit strip, scrolling action log.

- [ ] **Step 1: Write failing tests.** Collector: POST two events and `GET /stream` gets both. `/metrics` shows `chat_client_fps{device="desktop-alice"} 59`, and the NDJSON file has 2 lines. Sink: with the collector down, 6,000 emits keep ≤ 5,000 buffered, log one warn and never throw (Review Focus 4).
- [ ] **Step 2: Run** and expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify.** Start `pnpm observe` and the desktop app with `CHAT_OBSERVE=1`, react 5 times, then check that the live page at `http://127.0.0.1:7090/` shows 5 `react` rows and a CPU strip on desktop. Repeat on web with `?observe=1` and check that CPU/GPU are absent and the rest is present. Take one screenshot of each for the PR.
- [ ] **Step 5: Commit** `feat(observe): local collector, perf sampler and live page`

### Task 6: Grafana stack and the backend `/metrics` endpoint

Branch `react-pull/13-observe-grafana`.

**Files:**
- Create: `backend/internal/platform/observability/metrics/prom.go` (`Handler() http.Handler`: walks `expvar.Do`, writing Int as gauge, Map as `name{key="…"}`, `HistSnapshot` as `_bucket{le}` / `_sum` / `_count`)
- Modify: `backend/cmd/chat` core and CS admin muxes (mount `/metrics` next to `/debug/vars`)
- Create: `backend/deploy/observe/compose.yaml` (grafana, prometheus, loki, alloy, all with pinned versions), `prometheus.yml` (scrape core, CS admin and the collector), `alloy.river` (tail `.run/live/*.log`, `.run/*.log`, `frontend/.run/observe/runs/*.ndjson`), `grafana/dashboards/reactions.json`
- Modify: `backend/README.md` (an "Observe" section), `scripts/demo.sh` (`observe up|down`)
- Test: `backend/internal/platform/observability/metrics/prom_test.go`

**Interfaces:**
- Consumes the Task 2 metric names, the Task 3 line keys and the Task 5 `/metrics` names.
- Dashboard panels: REACT ack p50/p99 (`react_ack_ms`), rate limited by bucket, signals sent/merged/dropped, pull ms and bytes, client FPS and CPU per device, tap→paint p95, a Loki table of `react.batch` lines filtered by `trace_id`.

- [ ] **Step 1: Failing test.** `prom_test.go`: after `ReactRateLimited.Add("device", 2)` and `ReactAckLatency.Observe(30ms)`, the handler output contains `react_rate_limited{key="device"} 2` and `react_ack_ms_bucket{le="50"} 1`.
- [ ] **Step 2: Run** and expect FAIL.
- [ ] **Step 3: Implement** the exporter and the compose stack. The stack is separate from the Postgres/Redis compose and must not share container names with the chaos suites.
- [ ] **Step 4: Verify.** `scripts/demo.sh up && scripts/demo.sh observe up`, run `pnpm test:okr:3`, then open Grafana `http://127.0.0.1:3000` and check that the reaction dashboard shows non-zero `react_ack_ms` and Loki returns the run's `react.batch` lines. Add screenshots to the PR.
- [ ] **Step 5: Commit** `feat(observe): Prometheus text endpoint and local Grafana stack`

### Task 7: OKR report reads the event stream

Branch `react-pull/14-okr-ledger`.

**Files:**
- Create: `frontend/scripts/okr/ledger.mjs` (reads `.run/observe/runs/<run_id>.ndjson` and the backend logs)
- Modify: `frontend/tests/helpers/reaction/report.ts` (adds the ledger rows to the summary)
- Test: `frontend/tests/unit/reaction/ledger.test.ts`

**Interfaces:**
- `reconcile(events): { taps: number; applied: number; lost: string[]; doubled: string[]; neverConverged: Array<[msg, rev]>; convergeP: {p50, p95, p99} }`. It joins `react.tap.op_id` to the core's `react.applied` (via `react.acked.op_ids` → revs) and then `(msg, rev)` to each device's `react.converged`.

- [ ] **Step 1: Failing test.** A fixture of 3 taps where 1 has no ACK must give `lost = [that op_id]`. A duplicate `react.applied` for one op must give `doubled`. A signal that has no `react.converged` within 6,000 ms is listed in `neverConverged` and is not dropped from the percentiles' denominator.
- [ ] **Step 2: Run** and expect FAIL.
- [ ] **Step 3: Implement**, then make `all.sh` print the ledger table after the KR table.
- [ ] **Step 4: Verify** that `bash scripts/okr/all.sh` prints `lost 0 · doubled 0 · never converged 0` and a p95 within ±10% of the KR3 check.
- [ ] **Step 5: Commit** `test(okr): reconcile taps to applied rows to convergence from the event stream`

---

## Out of scope (next plan)

Spec family 5–9 beyond what the live tool needs: `anim.start/end` from the worker renderer, transport events (`offline.*`, `replay`), error and resource gauges for the server side, and audit. Production sampling and upload are also out, since the scope is test-only.

## PR workflow

Before creating each PR, run `gh pr list --head <branch>` and report what exists. Each PR is a draft based on the previous branch. Read the real number from `gh pr create` before writing "Depends on #N".
