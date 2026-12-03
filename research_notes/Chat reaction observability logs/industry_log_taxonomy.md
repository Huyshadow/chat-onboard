# Industry log and telemetry taxonomy for chat apps, with emphasis on message reactions

Research date: 2026-12-02. Web research only. Sections 1-5 hold cited findings; sections 6-7 hold the taxonomy and prioritisation, which are mostly my own synthesis (the schemas are proposals, not industry-published formats; they are marked as Inferences). No connection strings or credentials appear here.

## 1. How do Slack, Discord, WhatsApp/Meta, Telegram, LINE, Zalo/VNG and Messenger instrument messaging and reactions?

### Takeaway
Slack and Discord publish the most useful detail: both treat spans as structured events, sample hard (1% for Slack API traffic, fan-out-size-tiered for Discord), and join client and server by passing a trace id. Meta publishes only privacy-preserving aggregate client telemetry. Telegram documents reactions as a sync protocol (updates plus polling), not as telemetry. LINE material is mostly older and about metrics for Kafka/Armeria. I found no public Zalo internal observability material and no public Slack/Discord/Meta reaction-specific instrumentation write-up.

### Cited Findings
**Slack**
- Slack client tracing treats each span as "a structured log" sharing a `trace_id`; a trace is a tree of spans; the Tracer returns `nil` if the trace is not sampled so nothing is recorded. Context is passed explicitly (not thread-local) so it works across threads — [Slack: client tracing](https://slack.engineering/client-tracing-understanding-mobile-and-desktop-application-performance-at-scale/)
- Named client spans include `api:request` (children `api:queue_time`, `api:http_request`, `api:parse`), `db:perform_transaction` (`db:wait`, `db:execute`, `db:save`), and `view_load:<feature>` (`visible`, `up_to_date`) — same source
- Fields recorded: endpoint, HTTP status, bytes returned, a `success` tag on `*_attempt` traces (e.g. `message_send_attempt`), reads/writes per table, and a dropped-frame count added automatically to every trace (dropped frames = main thread busy longer than 16 ms). A `_background_flush` marker flags traces cut off by backgrounding — same source
- API request tracing sampled at 1% of requests across all clients; trace ids travel in HTTP headers so client and server logs join in one trace; "all span tags can be independently queried to form their own metrics"; scale "over a billion logs per day across almost 100 distinct traces" — same source
- Derived metrics named: message send success rate (used for user-visible reliability during incidents), launch time, view-load times, dropped-frame percentiles per trace type; retry behaviour during outages prompted exponential backoff — same source
- Notification tracing: each notification is its own trace with `trace_id = notification_id`; spans `notification:trigger` > `notify` > `sent` > `received` (received span's service name is the client: iOS/Android/Web/Desktop); notification traces sampled at 100% while sender request traces stay at 1%; the sender's trace holds span links to the notification ids; all events share timestamp resolution and time zone; the span id makes each event unique at source so no de-dup job is needed — [Slack: tracing notifications](https://slack.engineering/tracing-notifications/)
- That post says it answers: was it sent, where was it dropped, was it opened (funnel). It does not give a delivery-latency formula; sent→received latency is derivable from the shared timestamps but that is not stated — same source
- Slack's Service Delivery Index (SDI-R): API availability = successful requests / total requests; overall availability = status-site uptime x API availability; uptime counts minutes where a key workflow (send a message, load a channel, huddle) is below a threshold; content delivery "as measured at the edge" is an input; reported in "nines"; APIs weighted by importance — [Slack: SDI](https://slack.engineering/service-delivery-index-a-driver-for-reliability/). The post does not name the underlying logs, thresholds or weights.
- Slack real-time messaging post claims delivery across the world in 500 ms and elevated delivery latency under 20 s when a channel server is replaced; it describes no instrumentation — [Slack: real-time messaging](https://slack.engineering/real-time-messaging/)

**Discord**
- 2026 post: on-call investigations start from metrics and logs; there is instrumentation of how often each user-action type runs and how long it takes, but it "hinted at bursts but not user-facing impact"; per-minute in-memory "guild timings" were too high-volume to store for large guilds; slow-process stacktraces captured about every 100 ms — [Discord: tracing Elixir systems](https://discord.com/blog/tracing-discords-elixir-systems-without-melting-everything)
- Discord then built actor-level tracing: head sampling (root span decides, children follow); a second sampling layer in the sessions fan-out keyed by recipient count: always kept for 1 recipient, 10% at 100 recipients, 0.1% at 10,000+ (intermediate tiers not stated); trace context is a hex string whose low bit of the last byte is the sampled flag; context is carried in an `Envelope` with `trace_carrier` and `approximate_num_recipients`; gRPC headers between services — same source
- Cost numbers: span capture in the sessions service added about 10 CPU percentage points; forbidding root spans after fan-out cut average sessions CPU from 55% to 45%; naive context unpacking over gRPC doubled API CPU until the sampled bit was checked first. Example spans: `message_common.dispatch_message` 1.69 ms, guild fan-out to sessions 357 us — same source
- Rate limiting is exposed to clients via per-route buckets with `X-RateLimit-Bucket/Limit/Remaining/Reset-After` headers, `Retry-After` on 429 only, and `X-RateLimit-Scope` (user/global/shared); docs prefer `Reset-After` over the absolute `Reset` timestamp to avoid clock drift — [Discord rate limits](https://docs.discord.com/developers/topics/rate-limits). I did not find the specific add-reaction limit.

**Meta (WhatsApp/Messenger)**
- WhatsApp "DIT" de-identified telemetry collects usage, performance and reliability metadata (app/OS versions, whether a message was sent/delivered successfully, crashes). Pseudonymous client id rotated periodically; IP address stripped at edge; clients get tokens over an authenticated channel (VOPRF) then upload logs over an unauthenticated one; tokens reusable up to 64 times/day; re-identification risk is measured and collection stops past a threshold; article describes it as still in testing — [Meta Engineering: DIT](https://engineering.fb.com/2021/04/16/security/dit/) (2021, older)
- Meta "Messaging at Scale" (2023) material mentions a trade-off between low sync latency and persisting before rendering; no send-latency instrumentation detail found — [Messaging at Scale](https://atscaleconference.com/messaging-at-scale/) (search summary only, not fetched)

**Telegram**
- Reactions are `messages.sendReaction` (reactions sent in ascending order, caps `reactions_uniq_max`, `reactions_user_max_default/premium`); the author receives `updateMessageReactions` if notifications on; other clients are told to short-poll visible messages (not sent by them, with `message.reactions`) every ~15-30 s via `messages.getMessagesReactions`; other sessions get `updateRecentReactions` then refetch. The page states no consistency model and no rate-limit/FLOOD_WAIT behaviour — [Telegram: reactions](https://core.telegram.org/api/reactions)
- `updateMessageReactions` carries `peer`, `msg_id`, optional `top_msg_id`, `saved_peer_id`, `reactions`; schema differs per layer — [updateMessageReactions](https://core.telegram.org/constructor/updateMessageReactions.md)

**LINE / LY Corp**
- Older material (2017-2019): Prometheus/Grafana for Kafka (jmx_exporter, consumer-lag exporter), target "< 10 ms at 99th percentile" for the Kafka layer, a dedicated distributed Kafka client to measure the whole stack because real-client metrics were insufficient; Armeria exports per-API request totals split by success/failure, latency quantiles, request/response sizes, active/pending counts; recommended SLIs are API response time (latency) and API error rate (availability); observability costs <5% infra — [LINE Zipkin wiki](https://cwiki.apache.org/confluence/display/ZIPKIN/LINE), [LINE metrics-driven development](https://www.slideshare.net/slideshow/metrics-driven-development-with-dedicated-observability-team/92437291) (via search summaries; slides not fully read). LINE rebranded to LY Corp in Oct 2023; newer posts are at [LY Corp tech blog](https://techblog.lycorp.co.jp/en/the-evolution-of-the-ly-observability-platform) (not read).

**Zalo/VNG**
- No public material on Zalo's internal delivery metrics, SLOs or observability tooling was found. Only an old ZingMe web-chat deck (connection / storage / delivery-worker split) and VNG Cloud's commercial vMonitor product were found — [ZingMe deck](https://de.slideshare.net/thanhcnn2000/zing-me-real-time-web-chat-architect), [vMonitor](https://vngcloud.vn/en/product/vmonitor-platform). Not evidence of Zalo's own practice.

### Inferences
- The pattern common to Slack and Discord is: always-on cheap metrics for health, plus sampled traces whose sampling rate falls as fan-out grows. A reaction on a busy message is a fan-out event, so Discord's tiered sampling is the closest published analogue for reaction fan-out spans.
- Slack's "per-notification trace with `trace_id = notification_id`" maps naturally onto reactions: one `trace_id` per reaction op (client op id), with `received` spans per recipient device. Because a popular message could create many recipients, sample the per-recipient spans but keep the sender-side op 100%.
- Telegram's design (push update plus 15-30 s poll plus refetch) implies the industry treats reaction counts as eventually consistent with a repair path, so "count convergence" is the correct SLI rather than strict ordering.
- Since the repo's own design is a SIGNAL then pull/verify model, the Telegram poll cadence is a useful comparison number for convergence-time targets.

### Gaps
- No public Slack, Discord, Meta, LINE or Zalo write-up on reaction-specific telemetry was found.
- Discord's full client-side telemetry (send latency, frame metrics) is not documented publicly in anything I found.
- Zalo internal practice: nothing public. (The project's own research_notes/ remain the reference.)
- Meta/LINE items above rely partly on search-result summaries of slides rather than full-text reads.

## 2. What does OpenTelemetry recommend (traces, metrics, logs, RUM, semantic conventions, correlation ids across client to gateway to core)?

### Takeaway
OTel's messaging conventions (still "Development" status) model publish/receive/process as spans correlated by span links and a message-creation context, with `messaging.client.operation.duration` and related histograms. Browser/RUM conventions are also in Development; W3C Trace Context (`traceparent`) is the standard carrier, with explicit advice to restart traces at untrusted boundaries. For reactions there is no convention, so custom attributes under an app namespace are needed.

### Cited Findings
- Messaging spans: operation types `create` (PRODUCER), `send` (PRODUCER if its context is the creation context, else CLIENT), `receive` (CLIENT, pull), `process` (CONSUMER, push), `settle` (CLIENT). Span name `{messaging.operation.name} {destination}`. Producers attach a creation context to each message; links (not parents) are the default for batch/consumer correlation because a span has one parent. Attributes include `messaging.message.id`, `messaging.message.conversation_id`, `messaging.batch.message_count`, `messaging.system.name`, `messaging.destination.name`, body/envelope size (opt-in) — [OTel messaging spans](https://opentelemetry.io/docs/specs/semconv/messaging/messaging-spans/)
- Messaging metrics: `messaging.client.operation.duration` (histogram, s), `messaging.client.sent.messages` (counter), `messaging.client.consumed.messages` (counter), `messaging.process.duration` (histogram, s). Required attrs: `messaging.operation.name`, `messaging.system.name`; conditionally `error.type`, `messaging.destination.name`, `server.address`. Most attrs Development; `error.type`, `server.address`, `server.port` Stable — [OTel messaging metrics](https://opentelemetry.io/docs/specs/semconv/messaging/messaging-metrics/)
- Transition: instrumentations on older versions keep them by default; opt in via `OTEL_SEMCONV_STABILITY_OPT_IN`, `messaging/dup` emits both — [OTel messaging spans](https://opentelemetry.io/docs/specs/semconv/messaging/messaging-spans/)
- Browser: event `browser.web_vital` (Development) with `browser.web_vital.name` (`cls`, `fcp`, `inp`, `lcp`, `ttfb`), `.value`, `.delta`, `.id` (required), `.rating` (`good`/`needs-improvement`/`poor`), `.navigation_type` — [OTel browser events](https://opentelemetry.io/docs/specs/semconv/browser/browser-events/)
- 2026 RUM status: Browser SIG exists and is working toward conventions (page URL, fetch URLs); Browser SDK and event instrumentations are experimental 0.x; Elastic's EDOT emits `session.start` only for sampled sessions; I found no official session semconv — [W3C RUM CG June 2026](https://w3c-cg.github.io/rum/meetings/2026/2026-06-10/index.html), [Elastic EDOT browser](https://www.elastic.co/docs/reference/opentelemetry/edot-sdks/browser/telemetry), [Datadog OTel news May 2026](https://opensource.datadoghq.com/otel-news/2026/05/)
- W3C Trace Context: `traceparent = version-traceid(32 hex)-parentid(16 hex)-flags` e.g. `00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01`; sampled flag is the low bit; `tracestate` up to 32 vendor entries; no PII in either header; public-facing services should not blindly continue client-supplied sampled traces (DoS, forged ids, vendor bills) and may restart traces at trust boundaries — [W3C Trace Context](https://www.w3.org/TR/trace-context/)
- Sampling: head sampling (consistent probability keyed on trace id) is simple but cannot see the whole trace; tail sampling keeps errors/slow traces but needs stateful collectors; hybrid is common; consider sampling at roughly 1,000+ traces/s; avoid when only aggregates are needed — [OTel sampling](https://opentelemetry.io/docs/concepts/sampling/)

### Inferences
- A client-originated reaction op should carry a W3C `traceparent` (or a custom op id mapped to one) from client to CS gateway to core. Because the client is untrusted, the gateway should either honour only authenticated, rate-limited trace headers or start its own trace and record the client op id as an attribute plus a link (the W3C DoS guidance).
- Reactions are fire-and-forget batches, so the OTel "batch with links" model fits: one `send` span for a REACT batch, linking to per-op creation contexts, with `messaging.batch.message_count`.
- Metrics emitted from spans that are sampled will be wrong; counters/histograms for SLIs should be recorded independently of trace sampling (my inference from head-sampling limits; the OTel page did not cover metrics accuracy).

### Gaps
- No OTel semantic convention exists for reactions or for client "tap to ack" latency; custom names are required.
- Official browser session conventions not found.
- OTel guidance on clock skew between client and server was not found; see section 3.

## 3. Structured event logging best practice: schema, correlation/trace ids, client/op ids, clock skew, sampling, PII, volume budgets

### Takeaway
Best practice is one wide, high-cardinality event per unit of work per service hop (canonical log line), carrying request/op ids and identity, emitted even on failure, with sampling decided by value (keep errors and rare cases) and PII kept out of ids and headers. Clock skew guidance is the weakest area: use server-side timestamps for authoritative ordering and treat client timestamps as advisory.

### Cited Findings
- Stripe canonical log lines: one extra wide line per request at the end; fields include method, path, status, authenticated user and how, rate-limit allowed/quota/remaining, total duration and DB time, query count, request id; emitted from an `ensure` block so it is written even on exceptions, with its own rescue so logging never fails the request; serialised via protobuf to Kafka then S3/Presto/Redshift; the post notes it is less quick than pre-built metrics but far more flexible; example `canonical-log-line rate_allowed=false user_id=... http_status=429` — [Stripe](https://stripe.com/blog/canonical-log-lines)
- Wide events: cardinality = unique values per field, dimensionality = fields per event; guidance is one event per service hop at completion, consistent schema, propagate request ids; originated with Brandur Leach 2016 / Stripe 2019, promoted by Charity Majors as "observability 2.0" — [Honeycomb structured events](https://www.honeycomb.io/blog/structured-events-basis-observability), [Neon logging skill (secondary)](https://smithery.ai/skills/neondatabase/logging-best-practices), [PostHog logging best practices](https://posthog.com/docs/logs/best-practices.md)
- Frontend wide events: put stable session attributes (browser, device, app version, plan, team id) as resource attributes on every span; add dynamic attributes via span processors; span-specific attrs via hooks; Honeycomb prices per event not per attribute, up to 2,000 attributes/span — [Honeycomb frontend wide events](https://www.honeycomb.io/blog/high-cardinality-instrumentation-wide-events-frontend-apps). The post gives no sampling guidance.
- Slack: use one timestamp resolution and time zone for all events; durations in a duration field; span id unique per event so no dedupe job; sample 1% for request traces but 100% for notifications; `_background_flush` marks incomplete traces — [Slack notifications](https://slack.engineering/tracing-notifications/), [Slack client tracing](https://slack.engineering/client-tracing-understanding-mobile-and-desktop-application-performance-at-scale/)
- Discord: sampling should scale with fan-out; 10 points of CPU for span capture shows per-event cost is real; check the sampled bit before unpacking context — [Discord](https://discord.com/blog/tracing-discords-elixir-systems-without-melting-everything)
- W3C: no PII in trace headers; ID generators must not use user-identifiable data such as IP — [W3C Trace Context](https://www.w3.org/TR/trace-context/)
- Meta DIT: pseudonymous rotating client id, IP stripped at edge, measure re-identification risk — [Meta](https://engineering.fb.com/2021/04/16/security/dit/)
- Discord docs prefer relative `X-RateLimit-Reset-After` seconds over absolute reset timestamps because of clock drift — [Discord rate limits](https://docs.discord.com/developers/topics/rate-limits)

### Inferences
- Recommended event envelope for every log type (my proposal): `ts_client`, `ts_server`, `seq`/`event_id` (unique, makes duplicates detectable), `trace_id`/`span_id` (W3C), `op_id` (client-generated reaction op id, stable across retries), `conv_id`, `msg_id`, `user_id_hash`, `device_id`, `session_id`, `app_version`, `build`, `platform`, `proto_version`, `env`, `schema_version`. Keep `op_id` separate from `trace_id` so retries after offline replay are one logical op but several attempts (`attempt` counter).
- Clock skew: compute durations on a single clock (client monotonic `performance.now()` for client-only spans; server clock for server spans); for cross-device convergence use the server's commit timestamp/pts as the reference and the client's receive time minus an estimated offset (e.g. NTP-style offset from a handshake). Report client wall-clock differences only as advisory. This is my synthesis; no authoritative source was found.
- Volume budget: keep per-tap events at 100% for failures/slow/limited/duplicate outcomes and sample successes (tail-like keep rule at the client: always upload ops whose outcome is not `ok` or whose latency exceeds a threshold). For test/OKR runs, sample 100% (finite, short runs) as Slack does for notifications; for production use fan-out-tiered sampling like Discord.
- PII: never log message text or emoji-to-user mappings in clear in telemetry; hash user ids; reaction emoji ids are low-risk but treat the (user, message, emoji) tuple as personal data in production.

### Gaps
- No authoritative source on cross-client clock-skew correction in event logs was retrieved (Jaeger/Tempo skew adjustment and NTP-style offsets are known practice but not sourced here).
- No concrete industry volume-budget numbers other than Slack's "over a billion logs per day across almost 100 traces" and the 1% sample.

## 4. Client performance measurement: long tasks, frame drops (INP, FPS), Electron/web RUM, mobile vitals

### Takeaway
For web/Electron renderers use Event Timing (INP) for interaction latency, Long Animation Frames (LoAF) for frame-level jank with script attribution, and Long Tasks as a cheaper fallback; for mobile use frame metrics (slow >16 ms, frozen >700 ms). Slack already ships a dropped-frame count on every client trace.

### Cited Findings
- INP: the longest interaction observed (ignoring outliers) over a visit; three phases: input delay, processing duration, presentation delay; thresholds at the 75th percentile of field loads: <=200 ms good, 200-500 ms needs improvement, >500 ms poor; best measured in RUM; the `web-vitals` library handles edge cases (keeps worst ~10 interactions to approximate p98, resets after bfcache restore, reports on `visibilitychange`); not covering iframe interactions — [web.dev INP](https://web.dev/articles/inp)
- LoAF: frame "long" when rendering is delayed beyond 50 ms; entry fields `startTime`, `duration`, `renderStart`, `styleAndLayoutStart`, `blockingDuration`, `scripts[]` (scripts over 5 ms with `invoker`, `sourceURL`, `sourceFunctionName`, `forcedStyleAndLayoutDuration`); buffer 200 entries; attribution covers main-thread scripts only (not workers/cross-origin iframes); `blockingDuration` relates to input delay, `duration` to smoothness; Long Tasks is not deprecated; examples use 100 ms as a reporting threshold; web-vitals v4+ exposes LoAFs intersecting the INP interaction — [Chrome LoAF](https://developer.chrome.com/docs/web-platform/long-animation-frames)
- LoAF support: Chrome and Edge 123+, not Firefox/Safari — [web search summary of Chrome docs](https://developer.chrome.com/docs/web-platform/long-animation-frames?hl=en)
- Electron: Datadog Browser SDK covers renderer processes only; the Datadog Electron SDK covers main + renderer, links APM spans to the RUM session and reports native minidump crashes; Sentry Electron must be initialised in main and each renderer, lists long tasks (>50 ms) and has renderer profiling (Chromium-only); main-process performance instrumentation in Sentry was a feature request — [Datadog Electron SDK](https://www.datadoghq.com/blog/datadog-electron-sdk/), [Sentry Electron](https://docs.sentry.io/platforms/electron), [Datadog guide](https://docs.datadoghq.com/real_user_monitoring/guide/monitor-electron-applications-using-browser-sdk/)
- Android vitals: slow frame >16 ms (60 fps budget), frozen frame >700 ms, ANR >5 s; JankStats builds on FrameMetrics (API 24+); games use "slow session" (>25% slow frames, 50 ms gap) — [Android slow rendering](https://developer.android.com/topic/performance/vitals/jank), [Android frozen frames](https://developer.android.com/topic/performance/vitals/frozen)
- Slack: dropped-frame count on every client trace; main thread busy >16 ms causes dropped frames — [Slack client tracing](https://slack.engineering/client-tracing-understanding-mobile-and-desktop-application-performance-at-scale/)
- OTel `browser.web_vital` event has an `inp` name and rating — [OTel browser events](https://opentelemetry.io/docs/specs/semconv/browser/browser-events/)

### Inferences
- A reaction animation (Lottie/canvas in a worker, as this project uses) produces frames the main-thread LoAF cannot attribute if the work is in a worker. The measure must therefore combine: main-thread LoAF count/blockingDuration during the animation window, a `requestAnimationFrame` frame-gap histogram (frames >16.7 ms, >33 ms, >50 ms), and worker-side per-frame render time reported by the worker itself.
- INP is page-wide and 75th-percentile; for a feature SLI, measure per-interaction `tap -> next paint` (Event Timing entry for the pointer event on the reaction button) and report p50/p95/p99 for that interaction specifically rather than relying on page INP.
- LoAF is Chromium-only: fine for Electron and Chrome web; fall back to Long Tasks elsewhere.
- Mobile thresholds (16 ms / 700 ms) provide ready-made buckets for "jank" and "frozen" counts on the desktop animation test too.

### Gaps
- No published industry threshold for "reaction animation FPS". The numbers above are general UI thresholds.
- I did not verify iOS MetricKit hang thresholds.
- Electron main-process tracing coverage across vendors was not confirmed from primary docs (search summaries only).

## 5. How test/OKR or load-test reports are built from these logs (p50/p95/p99, convergence time, error budgets)

### Takeaway
Reports are built as "good events / valid events" SLIs with thresholds (Google SRE), evaluated as percentile and rate thresholds (k6), with care to avoid averages and coordinated omission, and with convergence expressed as t-visibility (probability a write is visible t ms after ack). Error budget = 100% minus SLO.

### Cited Findings
- SLI = good events / total (valid) events, 0-100%; spec vs implementation distinction; measurement sources compared: server logs (miss requests that never reach the backend), synthetic probes (miss partial-user issues), client-side instrumentation (most accurate but needs telemetry infrastructure); start with the cheapest relevant measurement — [Google SRE Workbook: implementing SLOs](https://sre.google/workbook/implementing-slos/)
- Error budget = 100% - SLO; e.g. 99.9% over 3M requests allows 3,000 errors; 1,500 errors burns 50% — same source (burn-rate alerting is in a separate chapter, not fetched)
- Four golden signals: latency (track success and failure separately; "a slow error is even worse than a fast error"), traffic, errors (explicit, implicit, policy), saturation; averages hide outliers; record request counts in latency buckets (roughly exponential) rather than raw values — [Google SRE book: monitoring](https://sre.google/sre-book/monitoring-distributed-systems/)
- k6 thresholds: pass/fail expressions such as `http_req_duration: ['p(95)<200']`, `http_req_failed: ['rate<0.01']`; custom `Trend`/`Rate`/`Counter` metrics; tag-filtered thresholds `metric{type:API}`; `abortOnFail` with `delayAbortEval`; any failed threshold gives non-zero exit; `checks` need their own threshold (`checks: ['rate>0.9']`) to fail the run — [k6 thresholds](https://grafana.com/docs/k6/latest/using-k6/thresholds/)
- Coordinated omission (Gil Tene): load generators that wait for a slow response before sending the next request omit slow-period samples and understate tail percentiles; HdrHistogram has a corrected recording mode; wrk2 / k6 arrival-rate executors schedule on a fixed timeline; measure from intended dispatch time — [Mechanical Sympathy thread](https://groups.google.com/g/mechanical-sympathy/c/icNZJejUHfE?pli=1), [arXiv 2605.00428](https://arxiv.org/pdf/2605.00428)
- PBS: t-visibility = probability a read started t after a write returns sees that write (e.g. "95% at 100 ms"); k-staleness counts versions; production example: 99.9% consistent-read wait fell from 45.5 ms to 1.85 ms moving HDD to SSD — [PBS, VLDB 2012](https://vldb.org/pvldb/vol5/p776_peterbailis_vldb2012.pdf), [CACM](https://cacmb4.acm.org/magazines/2014/8/177017-quantifying-eventual-consistency-with-pbs)
- Slack's SDI-R shows a published composite: API availability x workflow-based uptime, in nines — [Slack SDI](https://slack.engineering/service-delivery-index-a-driver-for-reliability/)

### Inferences
- Convergence report shape (proposed): for each reaction op, `converge_ms = max over observer devices (t_observer_count_equals_truth) - t_server_ack`; report p50/p95/p99, plus `never_converged` count in the window (must be 0). Express SLO as "X% of ops converge within T ms" (t-visibility), mirroring PBS, and compare T against Telegram's 15-30 s poll as a reference baseline.
- Do not average percentiles across devices or runs; store histograms (HdrHistogram or fixed buckets) per device and merge, or recompute from raw events. (Standard practice; the sources retrieved did not address merging explicitly.)
- OKR-style key results map to good/valid ratios: e.g. "tap to ack <= 300 ms for 99% of taps", "0 lost, 0 duplicate reactions in N ops", "count convergence <= 2 s for 95%", "0 long tasks > 100 ms during animation". Run the load generator open-loop (fixed arrival rate) to avoid coordinated omission when spam-tapping.
- Exit code discipline: reports should fail CI on a threshold breach (k6 model), consistent with the repo's rule that a pipe must not hide a failing exit code.

### Gaps
- Burn-rate alert formulas (multi-window) were not fetched.
- No published industry convergence-time SLO for emoji reactions was found.

## 6. Taxonomy of log types, with fields, sample schema, derived SLIs and industry examples

### Takeaway
Nine log families cover everything; the same envelope (section 3) is shared, and each family adds a few typed fields. The "Industry example" column below cites only what sections 1-5 found. Schemas are my proposals (marked), because no vendor publishes reaction schemas.

### Cited Findings
Industry anchors for each family (all sourced above):
- User-action/event log: Slack `message_send_attempt` with `success` tag; Meta DIT "message sent successfully" events; Stripe canonical line — [Slack](https://slack.engineering/client-tracing-understanding-mobile-and-desktop-application-performance-at-scale/), [Meta](https://engineering.fb.com/2021/04/16/security/dit/), [Stripe](https://stripe.com/blog/canonical-log-lines)
- Performance/latency log: Slack `api:queue_time/http_request/parse`, `view_load`, Discord per-action-type duration metrics, OTel `messaging.client.operation.duration`, LINE per-API latency quantiles — see sections 1-2
- Client rendering/frame log: Slack dropped-frame count, Chrome LoAF, INP, Android slow/frozen frames — section 4
- Sync/consistency log: Telegram poll + `getMessagesReactions` repair, PBS t-visibility — sections 1, 5
- Error/crash log: Datadog Electron SDK minidump crashes, Meta DIT crash events — sections 1, 4
- Network/transport log: Slack `api:http_request`, Discord rate-limit headers, Kafka client probe at LINE — section 1
- Server-side trace: Slack SlackTrace / notification traces, Discord actor tracing, OTel messaging spans — sections 1-2
- Audit log: Stripe canonical lines archived to S3/warehouse for dashboards (as a durable record); no chat-vendor reaction audit-log source found
- Resource log: Discord CPU cost of tracing and slow-process stack sampling every ~100 ms; Android vitals — sections 1, 4

### Inferences
Proposed taxonomy (schemas are illustrative JSON key lists; all share the common envelope from section 3: `event_id, ts_client, ts_server, trace_id, op_id, attempt, conv_id, msg_id, user_hash, device_id, session_id, app_version, platform, proto_version, schema_version`).

| # | Log type | Event names and fields (beyond envelope) | Derived metrics / SLIs | Industry basis |
|---|---|---|---|---|
| 1 | User action / event log | `react.tap` {emoji_id, action: add/remove/toggle, source: picker/quick/long-press, was_online, queue_depth}; `react.sent`, `react.acked` {rev, counts_hash, outcome: ok/dup/rejected/rate_limited}; `react.failed` {error_type, retryable} | taps/s, success rate (good/valid), reject rate, tap-to-outcome funnel | Slack `*_attempt.success`; Meta delivery success |
| 2 | Performance / latency log | `react.latency` {t_tap, t_enqueue, t_sent, t_ack, t_paint_ack, phases: queue_ms, encode_ms, net_ms, server_ms, db_ms} | tap-to-ack p50/p95/p99, tap-to-paint (optimistic) vs ack, phase breakdown, server tx duration | Slack api phases, OTel operation.duration, k6 Trend |
| 3 | Client rendering / frame log | `anim.start/end` {emoji_id, renderer: thorvg-worker/css, frames, dropped_16, dropped_33, dropped_50, max_frame_ms}; `longtask`/`loaf` {duration, blockingDuration, script source}; `inp` {value, rating, target} | animation jank rate (% frames >16.7 ms), long-task count per animation window, INP p75, FPS during noise/spam | Slack dropped frames; Chrome LoAF; web.dev INP; Android slow/frozen |
| 4 | Sync / consistency log | `react.signal_recv` {conv_id, rev_hint}; `react.pull` {reason, n_msgs, counts_changed, duration}; `react.verify` {msg_id, local_counts_hash, server_counts_hash, match}; `react.converged` {converge_ms}; `react.diverged` | convergence time (t-visibility), mismatch rate, pulls per signal, never-converged count | Telegram poll/getMessagesReactions; PBS |
| 5 | Error / crash log | `error` {error_type, stack hash, component, fatal}; `crash` {minidump id}; worker `lottie_fail` | error rate by `error_type`, crash-free sessions, error budget burn | OTel `error.type`; Datadog Electron minidumps |
| 6 | Network / transport log | `ws.connect/disconnect` {reason, rtt_ms}; `frame.out/in` {frame_type, bytes, seq}; `retry` {attempt, backoff_ms}; `offline.enter/exit` {duration} | reconnect rate, RTT, frame loss, retry count distribution, offline durations | Slack api:http_request and exp. backoff; Discord headers |
| 7 | Server-side trace / canonical line | per-request wide line at CS and core: `route, op_id, status, rate_allowed, bucket, queue_ms, db_ms, tx_retries, fanout_n, outbox_delay_ms`; spans: `cs.recv -> core.apply -> outbox.enqueue -> fanout.send -> device.recv` | server latency, fan-out delay (`fanout.send - ack` and `device.recv - ack`), rate-limit hit rate, saturation | Stripe canonical line; Slack notification trace; Discord actor tracing |
| 8 | Audit log | `reaction.applied` {actor, msg_id, emoji_id, before_rev, after_rev, decided_by_core}; admin/limit changes | provenance for lost/duplicate investigations; compliance | Stripe archive (no chat-specific source) |
| 9 | Resource log | process metrics: CPU, RSS, event-loop lag, worker queue depth, DB pool use, WS connection count, outbox backlog | saturation; telemetry overhead (target keep below Discord's 10-point CPU cost) | Discord CPU cost; SRE saturation signal |

Distinguishing note: "never lose a reaction" and "no duplicates" cannot be seen from latency data alone; they need op-level reconciliation: join `react.tap` (client) with `reaction.applied` (server) by `op_id`; `tap without applied` = lost, `applied count > 1 per op_id` = duplicate. This mirrors Slack's unique-span-id idea (no de-dup job).

### Gaps
- No public example schema for reaction events from any vendor; the table above is a proposal.
- No chat-vendor audit-log source found for reactions.

## 7. Which log types matter most for a reaction feature

### Takeaway
Rank (highest first): sync/consistency (convergence, lost/duplicate), user-action with op ids (reconciliation), latency (tap to ack, fan-out delay), client rendering (jank/long tasks during animation), transport (offline queue replay), server canonical line (rate-limit hits), then error, resource and audit. The reason is that reactions are cheap, high-frequency, idempotent-ish toggles whose failure mode is silent wrongness (a count that never converges) rather than outage.

### Cited Findings
- Slack's measurable "reliability" for send is a success rate on an `*_attempt` event plus edge availability (SDI-R) — [Slack](https://slack.engineering/service-delivery-index-a-driver-for-reliability/)
- Telegram solves reaction correctness by polling and refetching, i.e. consistency repair, not by trusting push — [Telegram](https://core.telegram.org/api/reactions)
- Discord found per-action timing metrics insufficient for user-facing impact and added fan-out-aware tracing — [Discord](https://discord.com/blog/tracing-discords-elixir-systems-without-melting-everything)
- Google SRE: client-side measurement is most accurate; server logs miss requests that never reach the backend (relevant to offline taps) — [SRE Workbook](https://sre.google/workbook/implementing-slos/)

### Inferences
Priority table mapping to the requested reaction concerns (my synthesis from the above):

| Concern | Primary log(s) | Key fields | SLI / report line |
|---|---|---|---|
| Tap to ack latency | 2 (latency), 7 | t_tap, t_ack, phases | p50/p95/p99 tap-to-ack; good = ack within threshold / valid taps; separate success from failure latency |
| Fan-out delay | 7 (server trace), 4 | t_ack_server, t_outbox, t_device_recv per observer | p95/p99 ack-to-observer-receive; outbox backlog age |
| Count convergence across devices | 4 (sync) | local vs server counts hash, converge_ms, pulls | % ops converged within T; never-converged = 0; t-visibility curve |
| Rate-limit hits | 7 (canonical line), 6, 1 | rate_allowed, bucket, retry_after, over_budget | rate-limited share of taps; share recovered by retry; any silent drop |
| Animation jank | 3 (frame), 9 | dropped frames, LoAF blockingDuration, worker frame ms | % frames >16.7 ms; long tasks >50/100 ms per animation; INP for the reaction tap |
| Offline queue replay | 6 (transport), 1, 4 | offline duration, queued ops, replay attempts, replay outcome, op_id | replay success %, time-to-drain, duplicates after replay, order-dependent final state |
| Duplicate / lost reactions | 1 + 8 reconciliation by op_id | op_id, attempt, applied count | lost = 0, duplicate = 0 per N ops; the hardest SLI and the most valuable |

- Order of implementation for a test/OKR harness: first the op-id reconciliation (1 + 8), then convergence timing (4), then tap-to-ack with phase split (2/7), then frame log (3), then transport/offline (6), then server canonical lines with rate-limit fields (7), then error/resource.
- Always record in tests (100% sampling), as Slack does for notifications; in production sample successes and keep failures.

### Gaps
- Industry has no published target for "reaction convergence time" or "reaction tap-to-ack"; targets must be set from this project's own baselines.
- I did not research mobile iOS metrics, nor server-side metrics collection backends (Prometheus/OTel Collector) in depth.
