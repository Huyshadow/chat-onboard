# Observability: run the stack and add a log

There are four kinds of signal, and each has one place to add it and one place to see it. A **client event** is
`observe.emit(...)` in the app: it goes to the collector, which feeds the live page and Loki. A **server log line**
is `slog` in the core or CS: Alloy ships it to Loki. A **metric** is an `expvar` in Go, or a gauge in the collector:
Prometheus scrapes `/metrics`. A **harness series** is test evidence the OKR scripts save under `.run/okr-runs/`.
Everything here is test/dev only, binds `127.0.0.1`, and is off in a packaged build.

```text
app (web / desktop) ──observe.emit──▶ collector :7090 ──▶ live page  http://127.0.0.1:7090/
                                          │  └─▶ .run/observe/runs/<run>.ndjson ──Alloy──▶ Loki :3100
                                          └─ /metrics (chat_client_*) ─────────────────▶ Prometheus :9090
core / CS ──slog──▶ .run/*.log (demo) or frontend/.run/live/*.log (OKR) ──Alloy──▶ Loki
core / CS ──expvar──▶ /metrics (core port, CS --admin port) ──────────────────────▶ Prometheus
                                                         Loki + Prometheus ──▶ Grafana :3000
```

The list of events, with why each exists, is the Notion page *Reaction Log Catalog*. Add every new event there too. The events
and the collector metric that closed the catalogue's gaps are in section 8.

---

## 1. Run it

### Ports

| What | URL | Started by |
| --- | --- | --- |
| Live page (one row per tap) | http://127.0.0.1:7090/ | `pnpm observe`, or any OKR script |
| Grafana (dashboard *Reactions*, no login) | http://127.0.0.1:3000/ | `scripts/demo.sh observe up` |
| Prometheus (targets: Status → Targets) | http://127.0.0.1:9090/ | same |
| Loki | http://127.0.0.1:3100/ | same |
| Alloy (log shipper UI) | http://127.0.0.1:12345/ | same |

### A. Grafana, Prometheus, Loki and Alloy

```bash
cd backend
scripts/demo.sh observe up      # its own compose project, chat-observe; prints the URLs
scripts/demo.sh observe down    # stops it; volumes (history) stay
```

It is a separate compose project, so `scripts/demo.sh down` and the chaos suites never stop it. Loki answers 503
on `/ready` for about 15 s after start; that is normal.

### B. The live page

```bash
cd frontend
pnpm observe                    # node scripts/observe/collector.mjs, port 7090
```

Open http://127.0.0.1:7090/. The page is read from disk on every request (`Cache-Control: no-store`), so after a
change to `scripts/observe/live.html` a reload (Cmd+Shift+R) is enough. On connect, the collector replays its last
500 events, so a late page is not empty.

### C. Something to look at

Pick one:

- **OKR run (recommended).** `cd frontend && bash scripts/okr/all.sh` (or one KR: `scripts/okr/kr3-sync.sh`).
  It starts its own isolated stack (compose project `chat-learning-live`, database `chat_ui_test`, Redis DB 4),
  turns observing on, starts the collector if none is running, and writes events under its run id. If you started
  the collector yourself, the script uses it and leaves it running.
- **Demo stack, clicking by hand.** `cd backend && scripts/demo.sh up`, then open the app with observing on:
  desktop with `CHAT_OBSERVE=1` in the environment. Web needs two switches: start the web server with
  `CHAT_OBSERVE=1` (it adds the collector to the page's CSP `connect-src`, or the browser blocks the posts), then
  open the page with `?observe=1` (`&run_id=<name>` groups the events; `&observe_url=` points at another
  collector). Set `CHAT_LOG=debug` before `demo.sh up` to get the OK
  `react.batch` / `react.applied` / `react.pull` lines, which are debug level.

Prometheus scrapes both stacks: the demo (cores 8001–8003, CS admin 9101–9102) and the OKR stack (core 18001,
CS admin 19101). The stack that is not running shows **down** in Targets; that is expected.

### D. Find one reaction everywhere

1. Live page: click a row. The raw events show `op_id`, and the server lines are joined by `trace_id`.
2. Grafana → *Reactions* → paste the trace id into the `trace_id` box: the `react.batch` panel filters to it.
3. Grafana → Explore → Loki:
   - server lines: `{job="chat-backend", stack="live"} |= "<trace_id>"`
   - client events of one run: `{job="chat-client", run_id="<run>", event="react.acked"}`
4. Files, without Grafana: `grep <trace_id> frontend/.run/live/*.log` and
   `grep <op_id> frontend/.run/observe/runs/<run>.ndjson`.
5. In plain words: `cd frontend && pnpm logs` reads the latest run back (did every reaction arrive, how fast, what
   went wrong, was it smooth, the last taps with their `op_id`); `pnpm logs <op_id>` tells one tap's story on both
   devices; `pnpm logs --html` writes the same as `.run/observe/<run>.html`, every tap one click away, and opens it.

### E. SVG version of the OKR run

Same KR1 to KR5, but the six built-in reacts are drawn from SVG files instead of the Lottie set:

```
cd frontend && pnpm test:okr:svg        # = OKR_REACT_FORMAT=svg bash scripts/okr/all.sh
```

`OKR_REACT_FORMAT` is `lottie` (the default, the run described above) or `svg`. It works with any `scripts/okr/kr*.sh` too
(`OKR_REACT_FORMAT=svg bash scripts/okr/kr1-animation.sh`).

- **Files.** `scripts/import-reaction-assets.mjs --format svg` writes only `idle.svg` per react key (a small generated face, no
  network, no Lottie JSON, no webp) into `frontend/src/renderer/assets/reactions/`, and `--format lottie` (the default) copies the
  Telegram set. Either way it first clears the six react folders and leaves `reactions/.format` (`svg` or `lottie`) at the
  folder root. `ReactIcon` draws `idle.svg` when the build has it, else `idle.webp`, else the emoji; always through `<img>`. A react
  with no Lottie JSON simply never animates.
- **Switching forces a clean build.** The files are baked into the bundle by a build-time glob, so a stale build keeps drawing the old
  set. `scripts/okr/common.sh` compares `.format` with `OKR_REACT_FORMAT`; when they differ (or the folder is empty) it re-imports and
  deletes `.vite`, `out`, `.run/web-chat` and `.run/okr-b/web-client`, so the next build is clean. Earlier runs under `.run/okr-runs`
  are kept. Run the other format afterwards the same way and it switches back.
- **KR1 under svg.** The fps and long-task checks are measured exactly as in a Lottie run (the same 20 s window with 54 msg/s of
  noise). What changes is the "did it animate" guard: a Lottie run needs plays started > 0 (else the check is `deferred`, "no
  animation played"). An svg run needs **0** Lottie plays started, and, after the window, the bar's icons must be SVG images: every
  one of the six keys present, each an `<img>` whose source ends in `.svg`, none fallen back to a glyph. A violation is a `fail`, not a
  deferral. The check text ends with `react format svg`.
- **KR2 to KR5** are about counts, sync and the DAL and do not change. KR4's replay check counts play *requests* (the wrapper the app
  mounts when it decides to play), which do not depend on the files.
- **Reading the result.** The KR table printed at the end of the run has a `React format: svg` line under it, and
  the run's HTML report names the format in its eyebrow line. An svg run measures still icons: do not compare its KR1 numbers with a Lottie run's.

### Troubleshooting

| You see | Why | Do |
| --- | --- | --- |
| Live page: negative or huge gaps (−285 s) | An old copy of the page is open | Reload (Cmd+Shift+R) |
| Live page: "Reconnecting" | The collector stopped (an OKR run that started it stops it at the end) | `pnpm observe` |
| KR1 "no animation played" | `src/renderer/assets/reactions` is empty (gitignored), or holds the svg set (section E) | `pnpm assets:reactions`; the OKR scripts now do it themselves |
| Prometheus target down | That stack is not running, or it runs without `/metrics` (an old build) | Start or rebuild it |
| No client events in Loki | Alloy reads `frontend/.run/observe/runs` **of the worktree it was started from** | Run `observe up` from the same worktree as the app |
| No OK `react.*` lines | They are debug level | `CHAT_LOG=debug` (the OKR stack sets it) |

---

## 2. Add a client event

Example: a hypothetical `react.picker_opened` with `source` and `ms`.

**1. Emit it where it happens.** Application modules get the observer as an optional dependency
(`observe?: ReactObserver`); with observing off it is `noopObserver`, so emitting is always safe and never throws.

```ts
// src/renderer/features/chat/application/<module>.ts
deps.observe?.emit('react.picker_opened', { conv_id: convId, msg_id: msgId, source: 'long_press', ms });
```

- The envelope (`event_id`, `ts_client`, `device_id`, `user_hash`, `session_id`, `run_id`, versions) is added for
  you by `makeEvent` in `src/shared/observe/event.ts`. Pass only the event's own fields.
- Name it `<area>.<what_happened>` in the past tense, lower snake case after the dot.
- Include the join keys the event has: `op_id` (= `client_react_id`), `conv_id`, `msg_id`, `rev`. Without them
  the live page and the ledger cannot place it.
- Times: durations in ms from `performance.now()` differences, named `*_ms`. Never subtract wall clocks of two
  different devices.

**2. If the module has no observer yet,** add `observe?: ReactObserver` to its deps and pass it from the
composition root that builds it. The three roots: `src/renderer/features/chat/adapters/page-observer.ts` (page),
`src/chat/application/reactions/react-observe.ts` (chat process), `src/main/compose/observe.ts` (main process).

**3. Privacy.** Ids, emoji keys, counts and times only. Never message text, file names, or a raw user id (the
envelope hashes the user). An error carries `stack_hash`, never the stack.

**4. Test it** with a recording observer, as `tests/unit/reaction/react-pull-observe.test.ts` does:

```ts
const events: { event: string; [k: string]: unknown }[] = [];
const observe: ReactObserver = { emit: (event, fields) => events.push({ event, ...fields }) };
// ... drive the module ...
expect(events).toContainEqual(expect.objectContaining({ event: 'react.picker_opened', source: 'long_press' }));
```

Also test that the module works with `noopObserver`, which is the default.

**5. See it.** Run any OKR script, or the app with `?observe=1`. The *Events received* panel of the live page
counts it at once, and Loki has it under `{job="chat-client", event="react.picker_opened"}`, because Alloy turns
`event` and `run_id` into labels.

**6. Optional: show it on a tap row** in `frontend/scripts/observe/live.html`:

- To attach it to a tap: add a `case 'react.picker_opened':` in `onEvent()` and push it onto the tap's `evs`
  (look the tap up by `op_id`, as `react.latency` does).
- For a receiver event of a message: call `pushMsg(ev, {...})`. Records are keyed by **run, conversation and
  message**, because ids restart with every stack.
- For a device-level event (connection, errors): add it to `SYS_EVENTS`, and to `SYS_BAD` or `SYS_WARN` if it
  should be coloured.

Check the page against real data before committing: replay a run's NDJSON into a headless page and look for
negative or missing stages.

**7. Optional: make the OKR ledger count it** in `frontend/scripts/okr/ledger.mjs` (the `switch` on
`ev.event`), if it is a correctness signal like `react.diverged`.

---

## 3. Add a server log line

Example: the CS `react.batch` line in `backend/internal/cs/adapters/tcp/server.go` (`logReactBatch`).

```go
level := slog.LevelDebug // the OK path: only with CHAT_LOG=debug
if status != proto.ReactStatusOK {
	level = slog.LevelInfo // anything unusual is always logged
}
slog.Log(ctx, level, "react.batch", "trace_id", trace.ID(trace.From(ctx)), "conv", in.Conv,
	"ops", strings.Join(ids, ","), "status", status, "total_ms", total.Milliseconds())
```

Rules:

- **The message is the event name** (`react.batch`), and the fields are key/value pairs. Alloy parses the line as
  logfmt and keeps only `job`, `node`, `role`, `level` and `stack` as labels; everything else is searched with
  `|=`.
- **Always `trace_id`.** It is the join key with the client and the other node. Get it with
  `trace.ID(trace.From(ctx))`.
- **The happy path is debug, the unusual path is info or warn.** A line per reaction at info would flood a busy
  node.
- **Bound the size.** Cut long lists, as `maxLoggedOps` does (`a,b,c,+12`).
- **Privacy.** No user ids, no emoji, no text: op ids, conv and message ids, counts and times only.
- **Name durations `*_ms`** and take them from `time.Since` on this node.

**Test it** by capturing slog into a buffer, as `backend/internal/cs/adapters/tcp/react_line_test.go` does:
`slog.SetDefault(slog.New(slog.NewJSONHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug})))`, run the code,
then assert the message, the level and every field. Restore the default logger with `t.Cleanup`.

**See it:** `{job="chat-backend"} |= "msg=react.batch"` in Loki, or `grep` the node's log in `backend/.run/`
(demo) or `frontend/.run/live/` (OKR).

---

## 4. Add a server metric

All server metrics are stdlib `expvar` in `backend/internal/platform/observability/metrics`. `/debug/vars` shows
them as JSON, and `/metrics` renders the same variables for Prometheus (`prom.go`, no client library). Pick the
shape:

| You want | Declare (in `metrics.go` / `histogram.go`) | Use | Prometheus sees |
| --- | --- | --- | --- |
| A count | `ReactFoo = expvar.NewInt("react_foo")` | `metrics.ReactFoo.Add(1)` | `react_foo` |
| A count by a small set of keys | `expvar.NewMap("react_foo")` | `.Add(status, 1)` | `react_foo{key="OK"}` |
| A latency | `NewHistogram("react_foo_ms")` | `.Observe(d)` | `react_foo_ms_bucket{le=...}`, `_sum`, `_count` |
| A value read when scraped | `metrics.Gauge("react_foo", func() any {...})` (in `cmd/chat/core.go` or `cs.go`) | — | `react_foo`, or `react_foo_<key>` for a map |

Rules:

- **Map keys must be a small fixed set** (status, bucket, kind). Never a user, message, op or trace id: each key
  becomes a Prometheus series forever.
- Histogram buckets are fixed (1 ms … 5 s) and shared, so two histograms can be compared on one chart.
- `expvar` panics on a duplicate name. `metrics.Gauge` tolerates it, which is why gauges go through it.
- Test the counter where it moves, and check the exporter shape in `prom_test.go` if you add a new kind of value.

**See it:** `curl -s 127.0.0.1:18001/metrics | grep react_foo` (OKR core; the CS is on its admin port 19101),
then Prometheus → Graph → `rate(react_foo[1m])`.

**Put it on the dashboard:** edit `backend/deploy/observe/grafana/dashboards/reactions.json` (copy a panel, change
`title` and `targets[].expr`), or build it in Grafana, then *Share → Export → JSON* and paste it there. Grafana
re-reads the folder by itself (file provider, about every 10 s), so a reload of the dashboard shows it. Rates use
`rate(x[1m])`; percentiles use `histogram_quantile(0.95, sum by (le) (rate(x_bucket[1m])))`. Never average
percentiles.

---

## 5. Add a client metric

A client gauge is computed by the collector from the events it receives, so the app only emits an event.

1. Make sure the value is on an event, usually `perf.sample` (once a second) or a dedicated event.
2. In `frontend/scripts/observe/collector.mjs` → `createMetrics()`: read it in `add(ev)` and store it per device;
   write it in `text()` with the `gauge(name, help, rows)` helper. Name it `chat_client_<thing>[_unit]`, and label
   it with `device` only.
3. Test it in `frontend/tests/unit/observe/collector.test.ts`: POST an event with the field, then assert the line
   in `/metrics` (the test *two POSTed events reach /stream, show in /metrics* does this for `chat_client_fps`).
4. Prometheus scrapes the collector as job `collector`; add a panel as in section 4.

---

## 6. Add a harness series (OKR evidence)

A series is a JSON file of rows that a KR spec saves next to its check, for numbers that are not pass/fail (per-leg
times, per-device pulls). Use `recordSeries('<name>', rows)` from `frontend/tests/helpers/reaction/series.ts`, as
`device-pulls` does in `frontend/tests/e2e/reaction/live.ts`. It lands in `frontend/.run/okr-runs/<run>/`. Add a check (`recordCheck`) only for something
with a threshold.

---

## 7. Checklist before you commit

- [ ] Name follows `<area>.<what_happened>` (events, log lines) or `snake_case[_unit]` (metrics).
- [ ] Join keys present: `op_id` / `trace_id` / `conv_id` / `msg_id` / `rev`, whichever the event has.
- [ ] No text, file names, raw user ids, or ids as metric labels.
- [ ] The happy path is not louder than debug on the server.
- [ ] A unit test asserts the fields, and the code works with observing off.
- [ ] Seen once for real: live page or Loki for events and lines, `/metrics` and Prometheus for metrics.
- [ ] The Notion *Reaction Log Catalog* entry is added or updated (status 🟢 / 🟡 / 🔴, fields, why).

---

## 8. Reference: the events added for the catalogue gaps

| Event | Process | Fields (besides the envelope) | Emitted when |
| --- | --- | --- | --- |
| `react.effect_play` | page | `conv_id`, `msg_id`, `react_key`, `source` (`local` my own long press, `signal` another member's pulled change), `ms_since_signal` (only when the SIGNAL's arrival is known) | a reaction's BIG effect (`effect.json`, the long press's layer) started on a surface (`ReactionLottie` `onEffect`, wired in `MessageRow`). Not for a tap, not for an animation without that layer (the SVG set has none), not for a play the renderer refused. `anim.start` is every animation; this one is the effect |
| `chat_list.update` | page | `conv_id`, `reason` (`react`, `message`, `load`), `has_react_line`, `ms_since_signal` (a `react` change that follows a known SIGNAL, e.g. a closed chat's one background catch-up) | the "X reacted to your message" line of a chat in the list changed (`useChatListObserve`, `src/renderer/features/chat/presentation/conversations/chat-list-watch.ts`). Never who reacted, with what, or text |
| `observe.refused` | page, chat process | `status`, `dropped` (events in the refused batch) | the collector answered a batch with a permanent 4xx (not 408/429): the sink drops the batch without a retry. Transient failures keep their retry cap (`OBSERVE_MAX_ATTEMPTS`) |

`ms_since_signal` is `Date.now()` at the page minus `Date.now()` when the SIGNAL reached the chat process (same device, so the clocks agree).
The chat process names that time on `reactsApplied` (`signalAt`) only while observing, and the page keeps it in `src/renderer/observe/probe.ts`.

The collector counts what it refuses, by reason, and logs one line per reason per request:

| Metric | Labels | Meaning |
| --- | --- | --- |
| `chat_collector_refused_total` | `reason`: `too_large` (a POST body over 4 MB, the request got 413), `bad_json` (a line that is not JSON), `bad_event` (JSON that is not an event), `error` (the request failed another way) | Events or bodies the collector did not take. A bad line is dropped alone and the request still answers 204 |

---

## 9. Health: red means look here next

The logs answer "why"; they do not say "is it healthy". The top row of the Grafana dashboard *Reactions* does: one
cell per question, green or red against a fixed line, and the *Firing now* table lists the alert rules
(`backend/deploy/observe/rules/reactions.rules.yml`, group `reaction-health`) that are red now. Every rule's
`description` is the next step, so a red cell tells you where to go; the table below is the same in one place.
Where an OKR test already gates the number, the line is the same (FPS 50 = `FPS_MIN` of the live specs).
The others are proposals: the 500 ms bounds leave room under KR3's 1 s p95 convergence, and 100 ms is the usual
"feels instant" line. Change a line in the rule, the dashboard cell and this table together.

| Question | Cell / alert | Healthy | Red: look at | Then |
| --- | --- | --- | --- | --- |
| Does a tap feel instant? | Tap to paint p95 / `ClientTapToPaintSlow` | p95 ≤ 100 ms | Live page: the slow tap row, its stages | Long with high CPU / low FPS: main thread busy (animations, a big render). Long only at the ACK stage: next row |
| Is the server fast? | Ack p99 / `ReactAckSlow` | p99 ≤ 500 ms | Loki `{job="chat-backend"} \|= "msg=react.batch" \| logfmt \| total_ms > 500` → a `trace_id` | Oldest open transaction high: `PgOldestXactHigh`. Else the core's apply time for that batch |
| Is the server failing? | Failed acks + pulls / `ReactAckErrors`, `ReactPullErrors` | 0 | The INFO `react.batch` / `react.pull` lines (OK lines are debug) | `RETRY`/`error`: the core call failed or timed out. pull `retry`: Postgres error. `bad_request`: a client build sends a bad pull |
| Is catching up fast? | Pull p99 / `ReactPullSlow` | p99 ≤ 500 ms | Oldest open transaction first, then `react.pull` rows / more | A stuck horizon holds every pull. A long backlog paged by one device is slow but correct |
| Is the screen smooth? | Lowest FPS / `ClientFpsLow` | ≥ 50 fps | CPU panel of that device; plays started on the live page | A hidden or background window is throttled by the browser: not a bug. A reaction storm: the power ladder level |
| Does every tap reach the server? | Stuck reactions / `ClientReactStuck` | 0 (inflight drains within 2 min) | Live page: that device's taps with no `react.acked`; grep the `op_id` in the backend logs | No server line: it never arrived (socket). A line but no ACK: the "server failing" row |
| Is every device right? | Diverged (Loki, time range) | 0 | Explore `{job="chat-client", event="react.diverged"}`: `conv_id`, `msg_id`, `local_rev` vs `server_rev` | Data is wrong on a screen: top priority. Reproduce with that conv in `scripts/okr/kr3-sync.sh` |
| Does every device hear about it? | Signals dropped / `ReactSignalsDropped` (info) | 0 | Signals sent / merged / dropped panel | Not a loss: the next pull repairs it. Many on one chat: the big-group throttle should merge more |

Rate limited is not a health signal: under spam it is the design working (KR2). It turns into one only when a user
who is not spamming gets it, which a count cannot tell; look at the `react.batch` lines with `status=RATE_LIMITED`.

Test the rules after a change, from `backend/deploy/observe`:

```bash
docker run --rm -v "$PWD:/w" -w /w/rules --entrypoint promtool prom/prometheus:v2.55.1 test rules reactions.rules.test.yml
```

Prometheus reads the rule files at start: `scripts/demo.sh observe down && scripts/demo.sh observe up` to load a change.
