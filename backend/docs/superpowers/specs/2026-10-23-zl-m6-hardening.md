# ZL-M6: Hardening (design)

> **Code moved.** The `internal/...` paths below name the layout at the time this was written. The packages now live in the unit layout (`core`, `cs`, `client`, `tools`, `domain`, `contract`, `platform`); see [`docs/architecture.md`](../../architecture.md) for the current map.

**Date:** 2026-10-23 · **Source:** `docs/superpowers/specs/2026-10-23-codebase-audit-handoff.md` (the audit; its
§2–§9 are the requirements, its item ids S1…, C1…, A1… are used here unchanged).
**Scope:** every work package WP0–WP10 of the audit's §9, plus an end-to-end suite that runs every README demo
and drill against real processes, plus a live check of DeskFlow (`SRC/deskflow`, the desktop client) against
the hardened server.

ZL-M6 adds no product feature. Each work package closes audit items, adds a test that pins the failure
scenario, and updates the README (reading order, pattern catalogue, known limits) like ZL-M2…M5 did.

## 1. Decisions

Decisions that deviate from, or sharpen, the audit's suggested fixes are marked **(changed)**.

| # | Decision | Why |
|---|---|---|
| D1 | SYNC pages are bounded by rows (`SyncPageSize` 200) **and** encoded bytes (`SyncPageBytes` 512 KiB). A page always holds at least one message. `SyncResultMsg` gains `more` (true when the page was cut by rows or bytes); receipts ride only on a page with `more == false`. | S1. A message is at most ~25 KiB encoded (4000 chars × 6), so one message always fits; 512 KiB leaves room for the receipt snapshot under the 1 MiB frame. |
| D2 | Bytes are measured with `json.Marshal` per message, the encoder the CS uses to write the frame (HTML escaping on, `<` → `<`). | The audit's 6× inflation comes from exactly that escaping; measuring any other way under-counts. |
| D3 **(changed)** | A failed SYNC is reported as `ERROR{code, conv_id}` with **no `ref`**. The audit suggested `ref: "sync:<conv>"`. | DeskFlow's engine treats a ref-less ERROR as "catch-up request failed, restart catch-up" and a ref'd ERROR as a SEND failure keyed by `client_msg_id` (`deskflow/src/chat/engine.ts`). A synthetic ref would silently stop DeskFlow's catch-up forever. `ref` stays "the client_msg_id of a failed SEND" and nothing else. |
| D4 | zcli clears `syncing[conv]` on `ERROR{conv_id}`; code `retry` re-requests after backoff, any other code stops. | C1. |
| D5 | HELLO_OK is enqueued before the session is added locally or registered. | C3. DeskFlow already ignores a DELIVER before HELLO_OK; zcli did not. |
| D6 | `Leases.Fenced(ctx, p, epoch, seen)` and `drop` act only if `held[p]` is still that epoch. | C4. |
| D7 | PING **refreshes** the registry (Lua: set the field only if absent or already this node); only HELLO **claims** it. | C5, without changing the registry's value format, which fan-out parses. |
| D8 **(changed)** | C2 is fixed on the CS, not on the publisher: `deliverLoop` uses `ChannelWithSubscriptions`, and a re-subscribe after the first closes every session on that CS, so clients reconnect and run INBOX → SYNC. The audit's other option (PUBLISH receiver count 0 = failure) is rejected. | A stale registry entry for a dead CS also gets 0 receivers; treating that as a failure would retry an outbox row forever and, in kafka mode, block the partition. |
| D9 | Fair-share leases: live cores heartbeat into ZSET `seq:cores` (member `node|addr|mode`, score = expiry in ms). Each tick: renew; if `held > ceil(16/n)` release the surplus, highest partition first; acquire free ones while `held < floor(16/n)`, then while `held < ceil(16/n)`, one per tick. The router's on-demand `TryAcquire` ignores the target (availability first; the next tick sheds the surplus). | A1. Converges to 8/8 for 2 cores and 6/5/5 for 3. Handoff is safe because of fencing; "graceful" only removes retries. |
| D10 | The same ZSET is the core identity check: at startup a core refuses to run if a live member has its node name with a different addr, or a different bus mode. A CS refuses to start if `PUBSUB NUMSUB cs:<node>` > 0. | A4 + A3 mixed mode. NUMSUB is 0 right after a `kill -9` (the kernel closes the socket), so the demo's kill/start loop still works; a frozen CS keeps its subscription and correctly blocks a twin. |
| D11 | The core→CS envelope (`Envelope`, `Target`, `Channel`) and the identity headers move to `proto`. `cs` no longer imports `router` or `fanout`. | A2. The wire contract lives in one package. |
| D12 | New `internal/httpx`: one shared `http.Transport` (`MaxIdleConnsPerHost` 100, `IdleConnTimeout` 90s), `DecodeBody` (limit `proto.MaxFrame`), `WriteJSON`, `WriteErr`. | S2, P2, D3/D9 of the audit. |
| D13 | Metrics are stdlib `expvar` in a new `internal/metrics`, served at `/debug/vars` with pprof, on the core port and on a CS `--admin` port. No new dependency. | WP3. |
| D14 | Fan-out bulkhead: `router.Config.MaxFanouts` (default 256). When full, the fast path is skipped and the outbox row is left for the sweeper; a receipt is dropped (the SYNC snapshot repairs it). | P5. Spilling to the durable path loses nothing. |
| D15 | Fan-out is two Redis round trips: one pipeline for every member's bump + registry lookup + the sender's MarkRead, one pipeline for the PUBLISHes. Scripts in a pipeline use `Eval`, since `Run`'s NOSCRIPT fallback can't work inside a pipeline. | P1, D5 of the audit. |
| D16 | Circuit breaker `internal/breaker`: closed → open after 3 consecutive failures, open for 2s, then half-open with exactly one probe. One breaker per core URL, used by `cs.call` and `router.forward`. | WP5. |
| D17 | Rate limit: per-session token bucket on SEND at the CS, 20/s, burst 40. v2 gets `ERROR{rate_limited, ref, retry_after_ms}`; **v1 gets `ERROR{retry, ref}`** (rewritten in `cs/compat.go`). | WP10. DeskFlow (v1) marks any non-`retry` SEND error as failed for good. |
| D18 | Membership cache `internal/members`: cache-aside, TTL 30s, invalidated by a `conv_members` trigger that NOTIFYs channel `members`. Used by `authorize`, `fanout`, and kafka delivery. | WP8. |
| D19 | `CHAT_REDIS_DB` (default 0) selects the Redis database for every role. | The new process-level tests and the e2e suite must never touch demo data (Redis DB 0). |
| D20 | E2E suite in `e2e/` behind build tag `e2e`, with its own Postgres database `chat_e2e`, Redis DB 2, topic prefix `e2e.`, ports 17xxx/18xxx. It builds `bin/chat`, runs real processes, and drives zcli through stdin/stdout. It never runs in the normal gate. | The user's goal: "test through all the cases with e2e after the fixes". |
| D21 | DeskFlow is checked with a live lab test in the DeskFlow repo (`tests/lab/chat-live.lab.ts`) that runs DeskFlow's real chat client and engine against a running chat stack. It is left **uncommitted** in DeskFlow (that repo has its own work in progress). | The user's goal: "check the integration with DeskFlow". DeskFlow's own suites only use a fake CS. |

## 2. Wire changes (all additive)

| Frame / field | Change | v1 (DeskFlow) | v2 (zcli) |
|---|---|---|---|
| `SYNC_RESULT.more` | new, `omitempty` | ignored (DeskFlow re-asks while `last_seq > cursor`) | re-asks while `more` |
| `ERROR.conv_id` | new, `omitempty`, set for a failed SYNC | ignored | clears the SYNC flag |
| `ERROR.retry_after_ms` | new, with code `rate_limited` | never sent: rewritten to `retry` | waits at least that long |
| code `rate_limited` | new | never sent | treated like `retry` |

Limits DeskFlow enforces on every inbound frame (a failing frame drops its socket): `code` ≤ 64 chars,
`ref` ≤ 64, `message` ≤ 500, `node` ≤ 128, `media` ≤ 256, ≤ 200 messages per SYNC page, body ≤ 4000 chars,
`client_msg_id` ≤ 64.

## 3. Not in scope

Auth/TLS, a control plane, presence/typing, a schema registry, `golangci-lint` (not installed here; the
missing-error-check findings are fixed by hand where touched), parallel test packages (`-p 1` stays).
P3 (batching `Append` reads) stays undone: the audit only wants it with a benchmark.
