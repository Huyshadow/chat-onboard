# Internal docs and code: client-side message ordering in our chat app (checked 17 Nov 2026)

Scope: what the repo (main at `2eac5e0`, working tree has an uncommitted edit to `research_notes/zalo-send-verification.md`) and the Notion v2 hub already document and implement about per-conversation send ordering. Code reading only; nothing was run. Paths are relative to the repo root `/Users/lap15231/Desktop/Onboarding_Project/chat-onboard`. Notion was reachable through `plugin:engineering:notion` (search + fetch).

Status labels used below: **[built]** = in code on main; **[proposed]** = only in a doc; **[missing]** = needed for a "client-side only ordering, server does not enforce" design and not found anywhere.

## Q1. Which docs cover ordering?

### Takeaway
Ordering is covered in depth by two 16-17 Nov research notes (send flow + race cases) and their Notion copies, by the backend ZL-M2 spec/plan that introduced `dev_seq`, and by Zalo comparison notes. Every doc assumes the **server enforces** order (`dev_seq == last+1`). No doc designs or evaluates a client-only ordering scheme. The Notion race-cases page has a "full sweep" section (S1-S5, A1, L4) that the repo copy lacks.

### Cited Findings
- **Main send-flow doc**: short version says `dev_seq` is assigned on first send, per conversation, from 1 under a random `inc`, and the server commits only previous+1, allowing up to 8 in flight with order kept — [research_notes/2026-11-17-send-flow-client-id-outbox-dev-seq.md:10](research_notes/2026-11-17-send-flow-client-id-outbox-dev-seq.md). Its id table: `requestKey` (UI, idempotent IPC), `clientMsgId` (outbox key + server dedupe key), `dev_seq`+`inc` (order, server commits only `last+1` per `(user, device, inc, conv)`), `seq` (server position, "what everyone displays and syncs by") — same file :14-21. Notion copy: [Our chat client: how one message is sent](https://app.notion.com/p/41bc53c1d44c815ea5d1cbbe7c6f9196).
- **Race cases doc** (repo): R1-R14 only; no S-cases in the repo file (grep for "S1" returns nothing) — [research_notes/2026-11-16-send-storage-race-cases.md:22-37](research_notes/2026-11-16-send-storage-race-cases.md). The Notion version adds S1-S5, F, A, U, L groups (44 cases, 11 red) and a fix order — [Notion race-cases page](https://app.notion.com/p/41ac53c1d44c816983e8fde19a69a5ec).
- **Handoff**: lists S1 as "still the top send bug" and the Zalo-style send timeout as proposed only — [research_notes/2026-11-17-send-flow-docs-handoff.md:38-44](research_notes/2026-11-17-send-flow-docs-handoff.md).
- **Backend ZL-M2 spec** (origin of `dev_seq`): SEND gains optional `dev_seq` (0 = legacy unchecked); Append check order dedupe → dev_seq → fencing → insert; HTTP 409 + `out_of_order` with `expect`; client window W=8, go-back-N, renumber the head from `expect` if the device lost its counter — [backend/docs/superpowers/specs/2026-10-04-chat-clone-design.md:187-211](backend/docs/superpowers/specs/2026-10-04-chat-clone-design.md). Plan + acceptance cases (retry of committed message → dup ACK, never out_of_order; lost state → renumber; error on #1 of 3 → resend 1,2,3) — [backend/docs/superpowers/plans/2026-10-04-zl-m2-outbox-pipelining.md:7-29](backend/docs/superpowers/plans/2026-10-04-zl-m2-outbox-pipelining.md).
- **backend/README.md** Demo 6: `--window 1` vs `--window 8`, burst of 20 = 1.44 s vs 234 ms; verify order with a `select seq, dev_seq ... order by seq` query; "`dev_seq` rises by 1 with `seq`, even if you kill the owner core mid-burst" — [backend/README.md:39, 62-65](backend/README.md).
- **backend/docs/architecture.md**: Append is one transaction in a fixed order incl. "device-order check" — [backend/docs/architecture.md:111](backend/docs/architecture.md); `backend/CLAUDE.md:53-54` repeats the order.
- **Scaling path §7 "bench"** [proposed]: hold an early message up to ~300 ms on the owner core instead of refusing `out_of_order`; only ≤8 ahead; Go only, no DB change; "build only after parallel send and only if measurements show many refusals" — [research_notes/2026-11-14-scaling-path-beyond-mvp.md:65-90](research_notes/2026-11-14-scaling-path-beyond-mvp.md). Notion: [Scaling path](https://app.notion.com/p/418c53c1d44c819e8a49f1af13f2f7f5).
- **Zalo comparison notes** (all say Zalo does not keep send order):
  - "Nothing keeps messages in order. Two messages to the same chat can be in flight at once, and a retried message goes to the back of the line" — [research_notes/zalo-send-verification.md:11](research_notes/zalo-send-verification.md); the 17 Nov uncommitted §3a adds: queue is per server domain, in memory, off by default (`setting_feature: 0`), 13 concurrent when on, timed-out retries re-join as low priority "This is why order can break", and "Our outbox should not copy the per-domain queue as an ordering tool" — same file :110-127.
  - Zalo orders by timestamp then msg id, nudges a friend's message to "your time + 1 ms"; members can see different orders — [research_notes/zalo-timestamps-and-regions.md:8-9, 144-151, 200-206](research_notes/zalo-timestamps-and-regions.md); recommendation "Order by the server's per-conversation `seq`, not by time" — same file :218-224.
  - "No one guarantees order... order is rebuilt from timestamps on each device" — [research_notes/zalo-reliability.md:12, 34, 115-122, 171](research_notes/zalo-reliability.md).
  - Decision table: "Copy the speed, keep the order. Many sends in flight, each with `dev_seq`"; "Sort by time → Avoid" — [research_notes/zalo-pc-decisions-tradeoffs.md:22-23, 62](research_notes/zalo-pc-decisions-tradeoffs.md).
  - Zalo send sequence (save first as microtask, send `ne.then(C)`) — [research_notes/zalo-pc-db-guide.md:131-190](research_notes/zalo-pc-db-guide.md).
- **Frontend docs**: `frontend/docs/message-flow.md` and `architecture.md` have no ordering/dev_seq content (grep hits only on `window.desktop`) — [frontend/docs/message-flow.md:66](frontend/docs/message-flow.md).
- **Notion hub** search for "dev_seq out_of_order order" inside [v2 hub](https://app.notion.com/p/417c53c1d44c81118bb3df6bfa1dda21) returned: send-flow page, race-cases page, [Visual pack](https://app.notion.com/p/41ac53c1d44c81f189a8d7869c5f85f4) (sequence diagram: B and C arrive before A → ERROR out_of_order for B/C), [Zalo PC send flow](https://app.notion.com/p/417c53c1d44c8174a98ac20ad331823c) ("backend saves messages in order, so we copy the speed... and keep the order with dev_seq"), [Current DB vs Reaction Framing](https://app.notion.com/p/419c53c1d44c81ab8bb8c4af5f2788b4) ("messages ordered by server seq, own sends by dev_seq"), [Proposal details](https://app.notion.com/p/417c53c1d44c81fabcb6faf5e229c880) ("Order never depends on a clock"), and [Zalo reliability](https://app.notion.com/p/417c53c1d44c81539b05c7aa3188ec9d).

### Inferences
- The whole doc set is built on "server enforces per-device order; server `seq` is display order". A client-only design would invert the premise of every page; there is no prior art in the repo to reuse beyond the Zalo notes (which describe a system that does *not* keep order).
- The scaling-path doc's "the web app sends one message at a time per chat" (:77) is stale: parallel send (WINDOW=8) is now on main (see Q2).

### Gaps
- Did not fetch every Notion page in full; only the race-cases page was fetched. Visual pack and Proposal details content beyond the search highlights was not read.
- `frontend/tests/helpers` was not inspected in detail; tests are covered in Q2.

## Q2. How does the frontend client order sends today?

### Takeaway
[built] Outbox (insertion-ordered `Map`) is the queue; `pump()` sends up to `WINDOW=8` per conversation in outbox order, numbering each on first send with `dev_seq` under a per-conversation random `inc`. Correct order is enforced only by the server: retryable refusals (`retry`, `rate_limited`, `out_of_order`) trigger go-back-N of the same window; terminal refusals mark the entry failed and renumber the rest under a new `inc`. `dev_seq`/`inc` are memory-only, so any restart/session reopen renumbers; the server's `expect` is parsed but never used.

### Cited Findings
- `WINDOW = 8`; overridable by `deps.sendWindow` (`Math.max(1, deps.sendWindow ?? WINDOW)`) — [frontend/src/chat/application/engine.ts:22, 42](frontend/src/chat/application/engine.ts); `sendWindow?: number` — [frontend/src/chat/application/chat-engine.ts:49](frontend/src/chat/application/chat-engine.ts).
- Design comment: "Order is the server's: it commits a device's message only if its dev_seq is the previous one + 1 within its incarnation (inc), so B can never land before A. A refusal resends the window in order (go-back-N)" — engine.ts:31-34.
- State: `inFlight` (conv → ids), `devSeqs` (id → n), `nextDevSeq` (conv → n), `incs` (conv → inc), all plain in-memory Maps — engine.ts:35-39. `newInc()` = `i<counter><random base36>` and resets `nextDevSeq` to 1 — engine.ts:95-102.
- `pump(convId)`: returns if not current, not `online`, or a resend timer is pending; walks `outbox.values()` in insertion order; **skips** `failed` entries and ones already in flight; **stops** at an attachment still unsaved or `uploading`, or when the window is full; assigns `dev_seq` only if the entry has none; then `transmit()` — engine.ts:120-136.
- `transmit()` sends `{convId, clientMsgId, body, attachment?, devSeq, inc}` — engine.ts:104-112; wire mapping to `dev_seq`/`inc` — [frontend/src/chat/adapters/server/engine.ts:83-89](frontend/src/chat/adapters/server/engine.ts).
- Retryable classification: `retry || rate_limited || out_of_order` → `sendRejected{retryable:true}` with optional `retryAfterMs`; **`expect` is not mapped** — adapters/server/engine.ts:50-57. The protocol schema accepts `expect` — [frontend/src/chat/adapters/server/protocol.ts:69](frontend/src/chat/adapters/server/protocol.ts) — but no code in `src/chat` reads it (grep).
- Go-back-N: `resendWindow()` after `max(backoffDelay(attempt), retryAfterMs)` retransmits every id still in `inFlight` with the same ids and numbers, then `pump()`; if gone offline mid-wait, drops `inFlight` so post-catch-up pump resends — engine.ts:138-161, triggered at :445-449. No attempt cap or time limit (send-flow doc :156; Notion handoff "No send timeout... stays pending forever").
- Terminal refusal: entry `state='failed'`, persisted; the remaining window's `devSeqs` are deleted, `newInc()` is drawn, `release()` → `pump()` renumbers from 1 — engine.ts:451-462. Test: "a final failure renumbers what is still in flight under a new incarnation" expects `['b#1','c#2']` with a new inc — [frontend/tests/unit/chat/chat-engine.test.ts:274-286](frontend/tests/unit/chat/chat-engine.test.ts).
- ACK: removes outbox entry, stores row by `(convId, seq)`, `release()` (splice from window, delete `devSeqs`) → `pump()` — engine.ts:406-428, 167-175.
- Disconnect / connect: both clear only `inFlight` and cancel retries; outbox untouched — engine.ts:294-315. After catch-up `pumpAll()` resends with same id and same `dev_seq` (still in memory) — send-flow doc :74, engine.ts:163-165. `pump` refuses while `!online`, and `online` needs every conversation synced (Notion race-cases L4: "No send goes out until all of the catch-up is stored").
- Restart / session reopen: "These counters live in memory only, so every restart or session reopen renumbers whatever is left in the outbox" — send-flow doc :121; engine.ts:36-39.
- Save vs send: text is sent in the same tick as the (un-awaited) save; an attachment waits for its save (`unsaved`) and upload, holding everything behind it — engine.ts:478-526, 126.
- `failed` entries are skipped by `pump` (engine.ts:125); `retry()` sets them back to pending and calls `pump()` — engine.ts:557-566.
- Tests covering order: "sends every queued message of a conversation at once, numbered 1, 2, 3 within one incarnation" (:211), "on ERROR retry resends the whole window in order... (go-back-N)" (:236), "out_of_order (expect n) resends from n: what was ACKed is not sent again" expects `['a#1','b#2','c#3','b#2','c#3']` (:252-262), "rate_limited is a wait, not a failure" (:264-272), "after a reconnect the window goes out again in order with the same numbers" (:288) — [frontend/tests/unit/chat/chat-engine.test.ts](frontend/tests/unit/chat/chat-engine.test.ts). E2E: burst of 30 with `sendWindow` 1 vs default against the real server, "Order must hold either way: the server commits by dev_seq" — [frontend/tests/reaction-e2e/parallel-send.e2e.ts:1-30](frontend/tests/reaction-e2e/parallel-send.e2e.ts).
- Known send-order defects from the Notion full sweep (not in repo copy): **S2** late `out_of_order` refusals from the old numbering start an extra backoff after a terminal refusal (fix: echo inc/dev_seq in Error); **S3** "`pump` walks the outbox in insertion order, so a retried A (dev_seq 3) goes before B(1), C(2) after a reconnect" (fix: send numbered entries in dev_seq order first); **A1** a failed non-quota attachment save leaves a hidden `uploading` entry that blocks the chat — [Notion race-cases](https://app.notion.com/p/41ac53c1d44c816983e8fde19a69a5ec).

### Inferences
- The client treats `dev_seq` as a *server-side* gate, not a client-side order. With server enforcement removed, the client today would rely only on (a) the TCP stream order of its own SEND frames and (b) the server handling one socket's frames in order. Go-back-N resends would then *create* duplicates-in-order problems only if dedupe failed; but any reordering case (S3, failed-skip + Retry, refusal of a head while a later one passes) would commit out of order with nothing to stop it.
- Failed-skip semantics mean "send order = commit order" is already *not* a product rule: if B fails terminally and the user Retries it after C was ACKed, B commits after C (engine.ts:125, 451-462, 557-566). A client-only design must decide whether that is acceptable.
- Ignoring `expect` means the frontend cannot recover from a numbering mismatch except by waiting forever (S1).

### Gaps
- Did not read `persistence.ts`, `client-id.ts`, `session-wiring.ts` directly; their behavior is taken from the send-flow doc's evidence lines.
- No measurement of how often `out_of_order` occurs in practice (the scaling doc says "measure refusals" first; no result found).

## Q3. How do receivers order messages for display?

### Takeaway
[built] Display order is the server's per-conversation `seq` only. Stored rows are keyed by `(convId, seq)`; the UI shows sent history by seq, then the sender's own pending outbox entries in outbox insertion order, then locally drawn bubbles. `ts` is used only for grouping/labels and search. `proto.Message` carries no `dev_seq`, `inc` or `client_msg_id`.

### Cited Findings
- `proto.Message` fields: ConvID, Seq, ServerMsgID, Sender, SenderDevice, Body, TS, Attachment, Kind, RefSeq, Recalled, Sealed, EventSeq, Reactions, ReactionRevision — **no DevSeq/Inc/ClientMsgID** — [backend/internal/contract/proto/messages.go:114-144](backend/internal/contract/proto/messages.go). `client_msg_id` is only on `AckMsg` — messages.go:101-109; frontend `protocol.ts:25` (cited in race-cases R2).
- Client store: `store()` drops anything with `seq <= cursor` or already in `above`, adds to `above` and advances the contiguous cursor — [frontend/src/chat/application/engine.ts:76-83, 15-19](frontend/src/chat/application/engine.ts). SYNC pages are treated as the next slice "in seq order"; missing seqs are reported via `deps.skipped` and skipped — engine.ts:360-377.
- Page building: history page (`readHistory`) followed by outbox entries for that conversation not already sent — [frontend/src/chat/browser-runtime.ts:157-175](frontend/src/chat/browser-runtime.ts).
- Renderer merge: "Sent messages are identified by seq; unsent ones by clientMsgId, and they always sort after the history" — [frontend/src/renderer/features/chat/application/history-model.ts:50-67](frontend/src/renderer/features/chat/application/history-model.ts). Locally drawn bubbles "sort after everything" — [frontend/src/renderer/features/chat/application/conversation.ts:67-76](frontend/src/renderer/features/chat/application/conversation.ts); local bubble `ts: Date.now()` — conversation.ts:170.
- `ts` use: message grouping gap (`cur.ts - prev.ts <= GROUP_GAP_MS`) — [frontend/src/renderer/features/chat/presentation/utils/model.ts:29](frontend/src/renderer/features/chat/presentation/utils/model.ts); search sorts by ts — `search-core.ts:39`, `loaded-search.ts:17`. No thread-level sort by ts found.
- Docs agree: "Order by the server's per-conversation `seq`, not timestamps. One number, the same on every screen" — [research_notes/zalo-reliability.md:171](research_notes/zalo-reliability.md).
- R2: own message arriving by SYNC before its ACK shows twice because history rows carry no `client_msg_id` — [research_notes/2026-11-16-send-storage-race-cases.md:71-84](research_notes/2026-11-16-send-storage-race-cases.md).

### Inferences
- Receivers never see sender-side ordering metadata, so a client-only design cannot repair order on receivers unless the wire format adds `(sender, device, inc, dev_seq)` (or similar) to `proto.Message` and the receiver sorts/buffers by it. That is a protocol change (backend/CLAUDE.md requires DeskFlow compat + spec update, per handoff :41).
- If the server stops enforcing order, `seq` still gives every member the *same* order, just not necessarily the sender's typed order. Consistency across members survives; sender-intent order does not.

### Gaps
- Desktop (SQLite DAL) read ordering query not checked; assumed equivalent to IndexedDB `[convId, seq]` keys.

## Q4. Server side: is SEND processed serially per socket, and what does the core's dev_seq check do?

### Takeaway
[built] Per socket, SENDs are strictly serial: the CS reader goroutine reads a frame and calls `dispatch` → `relay` → synchronous HTTP `Core.Call` before reading the next frame. Concurrency for the same device can still occur across sockets (reconnect while an old relay is mid-call) and across cores (CS failover after a 5 s timeout while the first core may still commit). In the core, a per-conversation Sequencer mutex serializes appends on one core; the `dev_seq == last+1` check lives in `postgres.Messages.Append` after dedupe, backed by a partial unique index.

### Cited Findings
- Read loop: `for { ReadFrame; s.dispatch(ctx, sess, typ, body) }` — [backend/internal/cs/adapters/tcp/server.go:296-303](backend/internal/cs/adapters/tcp/server.go). Comment: "Requests from one socket are handled in order on the reader goroutine, which keeps a device's SENDs in the order the user typed them" — server.go:361-363. SEND → `s.relay(ctx, sess, "/send", ...)` inline — server.go:373-374.
- `relay` is synchronous: JSON decode, per-device rate limit (`sess.sends.Take()` → `rate_limited` with `RetryAfterMs`), then `s.cfg.Core.Call(...)` and enqueue ACK/ERROR; `e.Code, e.Expect = ce.Code, ce.Expect` passes `expect` through — server.go:459-528.
- Only READ/DELIVERED leave the reader goroutine (`queueCursor` → `go s.flushCursors`), explicitly so "SENDs stay in order on the reader goroutine" — server.go:402-424.
- CS→core: `Call` tries each core once from a rotating index; 5xx/network errors move to the next core; "Retrying a SEND on another core is safe ONLY because of dedupe"; default `CallTimeout` 5 s — [backend/internal/cs/adapters/corehttp/client.go:51-52, 77-139](backend/internal/cs/adapters/corehttp/client.go).
- Sequencer: per-conversation `convState.mu` held across "pick next seq + commit"; counter lazily loaded from MaxSeq; on any error marked unloaded — [backend/internal/core/application/chat/sequencer.go:12-20, 57-80](backend/internal/core/application/chat/sequencer.go). Scaling doc: a non-owner core forwards one hop to the owner — [research_notes/2026-11-14-scaling-path-beyond-mvp.md:20](research_notes/2026-11-14-scaling-path-beyond-mvp.md).
- Append order: register → dedupe (`findDuplicate` returns original, dup=true) → dev_seq check → recall lock → epoch fence → insert → event → outbox → notify — [backend/internal/core/adapters/postgres/messages.go:68-103](backend/internal/core/adapters/postgres/messages.go). The check: if `DevSeq > 0`, `SELECT COALESCE(MAX(dev_seq),0) ... WHERE sender_user, sender_device, inc, conv_id AND dev_seq > 0`; if `DevSeq != last+1` → `OutOfOrderError{Expect: last+1}` — messages.go:120-131. Comment: dedupe first so a retry of a committed message gets its ACK, not out_of_order; "Within one core the Sequencer's per-conv mutex serializes this check with the insert. Across cores... the partial UNIQUE index on dev_seq is the real guarantee" — messages.go:79-85.
- Index + columns: `dev_seq bigint NOT NULL DEFAULT 0`, `inc text NOT NULL DEFAULT ''`, `UNIQUE (sender_user, sender_device, inc, conv_id, dev_seq) WHERE dev_seq > 0`; inc exists because "a reset client's in-flight message could match the server's counter by chance and commit ahead of messages typed before it: review 2, finding #1" — [backend/migrations/001_init.sql:63-77](backend/migrations/001_init.sql).
- Wire: `SendMsg.DevSeq`/`Inc` optional, "0 means legacy client, don't check" — [backend/internal/contract/proto/messages.go:57-74](backend/internal/contract/proto/messages.go); `CodeOutOfOrder = "out_of_order" // an earlier dev_seq hasn't committed yet; nothing was written`, `ErrorMsg.Expect` — messages.go:211-240. HTTP mapping 409 + `expect` — [backend/internal/core/adapters/http/chat/errors.go:24-36, 58-59](backend/internal/core/adapters/http/chat/errors.go); `DevSeq`/`Inc` mapped into `chat.NewMessage` — [mapping.go:27](backend/internal/core/adapters/http/chat/mapping.go).
- Go reference client's safety argument depends on per-socket serial handling: "every copy sent with the OLD numbers went out on this socket before the renumbered copies, and the CS handles one socket's frames in order" — [backend/internal/client/application/engine.go:234-241](backend/internal/client/application/engine.go).

### Inferences
- **If the dev_seq check (messages.go:120-131) were removed**, a single socket's SENDs would still commit in frame-arrival order *when every one succeeds*, because relay is synchronous. Order would break when:
  1. A head SEND is refused but a later one in the same window passes: per-device rate limit (server.go:480-489, token may refill between frames), a core 5xx/timeout on one call but not the next (corehttp client.go:121-135), fencing during handover. The client's go-back-N then resends the head *after* the later one already committed (engine.ts:445-449).
  2. Reconnect: the old socket's relay can still be inside `Core.Call` while the new socket resends the window (engine.ts:294-303 resets and pumpAll resends) → two goroutines appending for the same device concurrently; the per-conv mutex makes each atomic but not ordered.
  3. CS failover after a 5 s timeout: core A may still commit after core B commits the later message.
  4. Client-side reorders already identified: S3 (retried higher-numbered entry sent before lower ones after reconnect), failed-skip + Retry, terminal-refusal renumbering.
  Dedupe (`(user, device, client_msg_id)`) would still prevent duplicates in all of these.
- The unique index `messages_dev_seq_u` would be meaningless without the check unless kept as a collision guard.

### Gaps
- Did not verify whether a new HELLO from the same device closes the old socket synchronously (presence registry/claim) — determines how real case 2 is.
- Did not read `core/application/chat/send.go` or the owner-forwarding code path; whether forwarding is synchronous was taken from the scaling doc.
- Whether Go's http client cancellation on timeout aborts the server-side pgx transaction was not checked.

## Q5. Known holes R1 and S1 (and related), with proposed fixes

### Takeaway
R1 (client id can repeat across a crash) and S1 (endless `out_of_order` after a session reopen) are both open on main; all fixes are **[proposed]**. S1 is the top send bug in the Notion fix order and is a direct consequence of memory-only `dev_seq`/`inc` plus dedupe-before-check.

### Cited Findings
- **R1**: a text SEND leaves before its save; after a crash `ids.last` on disk can be behind; offset restarts at 0 and restore looks only at outbox + `ids.recent`; with device clock behind server the next id can equal a sent one → server returns the old ACK (silent loss) or `ErrIDReused` in another chat — [research_notes/2026-11-16-send-storage-race-cases.md:39-44](research_notes/2026-11-16-send-storage-race-cases.md). 17 Nov update: still open; no race while running; fix options smallest first: (1) server time in `HELLO_OK` + `clock.observe()` (Zalo learns server time at login); (2) persist offset next to `ids.last`; (3) reserve-ahead hi/lo ceiling; (4) restore from own stored messages (needs R2 fix) — same file :46-57. `HELLO_OK` = `{node, media}`, no time — [backend/internal/contract/proto/messages.go:52-55](backend/internal/contract/proto/messages.go).
- **S1**: "X (dev_seq 1) commits but its ACK is lost; the session reopens... `incs`/`devSeqs` are memory only (`engine.ts:36-39`), so X and Y are renumbered 1, 2 under a new incarnation. The server's dedupe returns X's old ACK **before** the dev_seq check and records nothing under the new incarnation (`messages.go:114-130`). Y(2) is refused `out_of_order`, which the client treats as retryable (`adapters/server/engine.ts:54`), so it is resent for ever, and everything behind it waits." Fix: on `out_of_order` with `expect` below the window, renumber under a new inc; or have the server record `(inc, dev_seq)` on a dedupe hit — [Notion race-cases](https://app.notion.com/p/41ac53c1d44c816983e8fde19a69a5ec); also [research_notes/2026-11-17-send-flow-client-id-outbox-dev-seq.md:131, 170](research_notes/2026-11-17-send-flow-client-id-outbox-dev-seq.md). Verified in code: dedupe at messages.go:114-118 precedes the check at :120-131; frontend never reads `expect` (adapters/server/engine.ts:50-57).
- **No send timeout** [proposed]: after N seconds/attempts set `state='failed'` keeping the row (Zalo: failed after 30 s, error 112) — send-flow doc :11, :166-168.
- **S2/S3/L4/A1** (Notion only): see Q2. Fix order: (1) S1, A1, U4; ... (5) R1, S2-S5, ... "Each fix starts with a failing test" — [Notion race-cases](https://app.notion.com/p/41ac53c1d44c816983e8fde19a69a5ec). Send-flow doc: "None of the holes above has a failing test yet" (:175).

### Inferences
- S1 cannot occur in the Go terminal client because it persists `Inc` and `DevSeqs` in its state file (see Q6); the frontend diverged from the reference client on this point.
- In a client-only ordering design S1 disappears (no server check to loop on), but its root cause — numbering not durable across restarts — would instead become a silent ordering bug for receivers if receivers order by `(inc, dev_seq)`.

### Gaps
- No failing tests exist for R1 or S1; neither has been reproduced at runtime.

## Q6. Backend terminal client (Go reference engine): how it pipelines

### Takeaway
[built] Same window/go-back-N model (DefaultWindow 8), but more robust than the frontend: `dev_seq` and `Inc` are persisted in the state file and assigned at enqueue, `out_of_order` with a mismatched head uses `expect` to renumber, terminal refusals drop the message, and retries fall back to a slow periodic retry after 5 rounds.

### Cited Findings
- "a local store (sync cursors + a persisted outbox + dev_seq counters), a pipelined per-conversation send window with go-back-N" — [backend/internal/client/application/engine.go:13-17](backend/internal/client/application/engine.go); `DefaultWindow = 8`, "the server's dev_seq check keeps them in order" — :19-22; `MaxSendRetries = 5`, then `SlowRetry` forever "giving up for good would freeze the conversation" — :24-27.
- Persisted counters: `DevSeqs map[int64]int64` and `Inc string` in State; new incarnation only when the state file has none (`startIncarnation` = `uuid.NewString()`, renumbers pending from 1); dev_seq assigned at enqueue if 0 — [backend/internal/client/application/state.go:39-40, 50-81, 126-130](backend/internal/client/application/state.go); `Renumber(conv, from)` — state.go:148-161.
- `retry`/`out_of_order`/`rate_limited` → `onSendFailed`; on `out_of_order` where the head is the refused ref and `head.DevSeq != ev.Expect`, renumber queue from `expect` and save — engine.go:164-169, 242-256. Terminal (forbidden/bad_request) → drop so it doesn't block "head-of-line blocking forever" — engine.go:170-175.
- `goBack` debounced per conversation, generation-guarded so an old timer doesn't clobber a new connection; clears `inflight` and re-pumps — engine.go:258-297. Reconnect resets all flights and `pumpAll` — engine.go:181-208.
- `pump`: oldest first until Window; "if message 3 reaches the server while 2 was refused (failover), the server answers out_of_order for 3 instead of committing it, so the conversation can never end up as 1, 3, 2... TCP's sliding window and go-back-N, at the message level"; multi-message sends go out via `SendBatch` — engine.go:331-368.

### Inferences
- The Go client is the better model for durable numbering (persist inc + counters; use `expect`). Porting those two behaviors to the frontend would close S1 independent of any client-only redesign.
- The Go client also states the core assumption a client-only design would lose: correctness under failover depends on the server refusing 3 when 2 is missing.

### Gaps
- `frames.go` `SendBatch` encoding (whether batched SENDs are one write or several frames) not checked.

## Q7. Receive path: how the frontend applies DELIVER and SYNC frames

### Takeaway
[built] Every received message is keyed and deduped by `(convId, seq)` — not by `server_msg_id`. The engine keeps a contiguous `cursor` plus a set `above` of seqs stored past a gap; a DELIVER that reveals a gap (`lastSeq > cursor`) triggers a SYNC from the cursor; a SYNC page from the cursor is trusted as the authoritative next slice, and seqs missing inside it are declared skipped. Display = stored rows by seq, then pending outbox, then local bubbles. Server fan-out runs in background goroutines per message, so DELIVERs can arrive out of seq order; the client tolerates that.

### Cited Findings
- Frame → event mapping: `Deliver` → `{type:'message'}`, `SyncResult` → `{type:'history', fromSeq, messages, receipts}`, `InboxResult` → `inbox` items `{convId,lastSeq,readSeq}`, `Ack` → `accepted` — [frontend/src/chat/adapters/server/engine.ts:33-47](frontend/src/chat/adapters/server/engine.ts). `messageFromWire` keeps conv, seq, server_msg_id, sender, body, ts, attachment; sender_device, kind, ref_seq, recalled are not mapped — adapters/server/engine.ts:19-31. Wire schema has no `kind`/`ref_seq`/`recalled`/`client_msg_id` fields — [frontend/src/chat/adapters/server/protocol.ts:36-54](frontend/src/chat/adapters/server/protocol.ts) (zod objects strip unknown keys by default).
- Per-conversation state `{cursor, lastSeq, readSeq, above:Set}` — [frontend/src/chat/application/engine.ts:6-13](frontend/src/chat/application/engine.ts). `advance()`: while `above` has `cursor+1`, move cursor; prune `above` ≤ cursor; raise `lastSeq` — engine.ts:15-19.
- Dedupe: `store()` returns false if `seq <= cursor || above.has(seq)`; otherwise `persistMessage`, add to `above`, `advance` — engine.ts:76-83. No `server_msg_id` dedupe anywhere in the engine.
- DELIVER (`message`): `observeServerTs(ts)`; if stored: raise `lastSeq`; if sender is me (other device) → `markOwnRead`, else owe DELIVERED; `if (needsSync) requestSync`; `changed` — engine.ts:392-405. `needsSync` = `lastSeq > cursor` — engine.ts:257-260. `requestSync` sends `sync{fromSeq: cursor}`, one per conversation at a time, only while connected, flips phase to syncing — engine.ts:85-93.
- SYNC (`history`): stores each message; if the page answers the current cursor (`r.fromSeq === before`) and ends past it, seqs missing between `before+1` and the page end are reported via `deps.skipped` and the cursor jumps to the page end ("a seq missing before or between its messages does not exist, and asking again would never end") — engine.ts:340-377. Asks for the next page only on progress and a full page (`historyPageSize` = `SYNC_PAGE_SIZE`, 200 per the Go client constant) or remaining gap — engine.ts:378-385.
- INBOX on connect: each conversation's `lastSeq` raised from the server; `needsSync` → SYNC — engine.ts:319-338. `onConnected` clears `syncing`, `inFlight`, sends `inbox` — engine.ts:294-303. `maybeOnline` goes online only when no conversation is syncing, then flushes owed READs/DELIVEREDs and `pumpAll()`: "Resend only once caught up: an ACKed resend must land after the history it follows" — engine.ts:185-201.
- ACK of own send stores the row by `(convId, a.seq)` with `clientMsgId` — engine.ts:406-428 (only path that attaches `clientMsgId` to a stored row).
- UI order: page = `readHistory` (newest CHAT_PAGE by seq) + outbox entries not yet sent — [frontend/src/chat/browser-runtime.ts:165-175](frontend/src/chat/browser-runtime.ts); renderer `mergeLatest` keeps sent by seq then pending; drops shown rows if a seq hole would be unfillable (`gap: true`) — [frontend/src/renderer/features/chat/application/history-model.ts:50-67](frontend/src/renderer/features/chat/application/history-model.ts); local bubbles appended last — [conversation.ts:67-76](frontend/src/renderer/features/chat/application/conversation.ts).
- Server fan-out: `Send` calls `Deliver.Schedule` after commit, also for duplicates ("clients drop known seqs") — [backend/internal/core/application/chat/send.go:130-133](backend/internal/core/application/chat/send.go). `Schedule` runs each fan-out on a detached context inside a bulkhead of goroutines, spilling to the outbox sweeper (~0.5-0.6 s poll) when full — [backend/internal/core/application/delivery/scheduler.go:36-47, 67-99](backend/internal/core/application/delivery/scheduler.go). Fan-out skips only the sending device; the sender's other devices get the DELIVER — [backend/internal/core/application/delivery/fanout.go:49-58](backend/internal/core/application/delivery/fanout.go). "A PUBLISH reaching a node with no subscriber is silently dropped; that's fine, the device will SYNC" — fanout.go:46-48.

### Inferences
- Because each message's fan-out is an independent goroutine (or a sweeper pass), DELIVER for seq N+1 can reach a receiver before N. The client stores N+1 in `above`, sees `lastSeq > cursor`, and SYNCs from the cursor; N then arrives either by DELIVER or SYNC and both are deduped by seq. Display is unaffected because rows are read by seq.
- The `skipped` rule means a SYNC page is trusted absolutely: a seq the server's page omits is never asked for again. Ordering correctness on receive therefore depends on the server's Log being contiguous or intentionally holey (e.g. rolled-back seq). In a client-only design this assumption is unchanged since seq is still server-assigned.

### Gaps
- `deps.skipped` consumer and `persistMessage`/`readHistory` storage code (IndexedDB key path, desktop SQLite ORDER BY) were not opened; ordering by seq on read is inferred from the `[convId, seq]` keys (`indexeddb-store.ts:294`) and the cache comment "keys sort by seq" (`cache-db.ts:125`).

## Q8. Case table: ordering for sending and receiving, our code today

### Takeaway
Group and 1:1 use the identical path (per-conversation seq, per-device dev_seq); nothing in the client or server branches on conversation type. The server-enforced dev_seq keeps one device's sends in typed order through bursts, refusals, socket drops and failover; it does not order across members or across one user's devices (only server commit order, i.e. `seq`, does). The weak spots are restart (S1, R1), terminal failures with later Retry, attachments blocking, and recall (not handled by the frontend at all).

### Cited Findings
Columns: what decides order today; result for sender and receivers; status/holes. Code refs are frontend `engine.ts` = `frontend/src/chat/application/engine.ts` unless noted.

| # | Case | What decides order today | Sender sees | Receivers see | Holes / notes |
|---|---|---|---|---|---|
| 1 | 1:1 vs group | Same code: server `seq` per conversation from the Sequencer mutex (`sequencer.go:57-80`); `dev_seq` per `(user, device, inc, conv)` (`messages.go:120-131`). Fan-out to all members' sockets (`fanout.go:49-58`) | Same | Same; group only adds fan-out volume (bulkhead spill to sweeper, `scheduler.go:67-99`) | No conv-type branch found. Large groups → more out-of-seq DELIVERs → more gap SYNCs (inference) |
| 2 | One sender bursts (A,B,C…) | Outbox insertion order; `pump` sends up to 8 numbered 1,2,3 (`engine.ts:120-136`); CS relays one socket's SENDs serially (`server.go:296-303, 361-374`); server commits only last+1 | Pending bubbles in outbox order, then ACKed rows by seq (`history-model.ts:50-67`) | seq order = typed order | Covered by tests `chat-engine.test.ts:211`, e2e `parallel-send.e2e.ts`. README demo 6 |
| 3 | Two members send at once | Whoever's Append takes the per-conv Sequencer lock first gets the lower seq (`sequencer.go:57-70`) | Own pending bubble stays *after* all history until ACK (`history-model.ts:51`), then jumps to its seq position | Everyone sees the same seq order | No cross-member "send time" order; by design (Zalo notes contrast: Zalo orders by ts, `zalo-timestamps-and-regions.md:8`) |
| 4 | Retryable refusal (`retry`, `rate_limited`, `out_of_order`) | Go-back-N: whole in-flight window resent after backoff/`retry_after_ms`, same ids & numbers (`engine.ts:138-161, 441-449`); rate limit checked per SEND in CS (`server.go:480-489`) | Stays pending; no attempt cap, no timeout | Later messages refused until the gap commits, so order holds | `expect` ignored (`adapters/server/engine.ts:50-57`); S2 extra backoff from stale refusals (Notion) |
| 5 | Terminal refusal (forbidden etc.) | Entry `failed`, rest of window renumbered under new `inc` (`engine.ts:451-462`); `pump` skips failed (`engine.ts:125`) | Failed bubble with Retry/Discard; later messages proceed | Later messages commit *before* the failed one | Retry (`engine.ts:557-566`) commits it after newer ones → typed order not kept (inference) |
| 6 | Timeout (no answer) | No client send timeout exists; CS→core 5 s timeout then failover to next core (`corehttp/client.go:51-52, 90-139`) → `retry` → case 4 | Pending until ACK or reconnect | Order kept by dev_seq even if the first core commits late (unique index backstop, `001_init.sql:73-77`) | Zalo-style 30 s "failed" proposed only (send-flow doc :166-168) |
| 7 | Socket drop mid-window | `onDisconnected` clears `inFlight` only (`engine.ts:305-315`); on reconnect INBOX→SYNC catch-up, then `maybeOnline` → `pumpAll` resends with same ids/dev_seq (`engine.ts:185-201`) | Pending kept | Committed ones deduped (`messages.go:114-118`, original ACK); rest commit in order | S3: a retried entry with higher dev_seq can be sent before lower ones (insertion-order walk) → refused, then go-back (delay, not reorder, while server check exists). R2 duplicate bubble if own row arrives by SYNC before ACK |
| 8 | App restart with unsent outbox | Outbox reloaded from disk (`engine.ts:28-29` initial state); `devSeqs`/`incs` in memory only → renumbered from 1 under a new inc on first pump (`engine.ts:36-39, 127-132`) | Pending, resent after catch-up | If nothing committed: order kept. If an ACK was lost before restart: **S1** endless `out_of_order`, everything behind stuck | S1 (dedupe-before-check, `messages.go:114-131`). R1 id reuse → silent loss. Go client persists Inc/DevSeqs (`client/application/state.go:39-81`) and avoids S1 |
| 9 | Offline, then reconnect | `pump` refuses while `!online` (`engine.ts:121`); `online` only when every conv finished SYNC (`engine.ts:185-186`). Receive: INBOX raises `lastSeq` → SYNC from cursor (`engine.ts:319-338`) | Sends held until all catch-up done (L4 in Notion: "No send goes out until all of the catch-up is stored") | Live DELIVERs interleaved with SYNC pages are deduped by seq (`engine.ts:76-83`); gaps trigger SYNC (`engine.ts:401`); SYNC page holes are declared skipped (`engine.ts:360-377`) | Ordering correct; latency issue L4. R13 endless re-sync on full disk |
| 10 | Duplicates | Send: server dedupe `(user, device, client_msg_id)` returns original ACK (`messages.go:76-78`). Receive: seq-based dedupe; fan-out also re-runs on duplicate SEND (`send.go:130-133`) | ACK removes outbox entry once (`engine.ts:409-411`) | Never shown twice (same seq) | R2: own message via SYNC before ACK shows twice (history rows lack `client_msg_id`) |
| 11 | Gaps | Receiver: `above` set + `needsSync` → SYNC from cursor; SYNC page trusted, missing seqs `skipped` | n/a | Display by seq; renderer drops shown rows if an unfillable hole would show (`history-model.ts:58-66`) | Relies on server Log contiguity |
| 12 | Same user, two devices | Each device has its own dev_seq/inc space (key includes device, `001_init.sql:76-77`); both serialized only by the conv Sequencer | Other device's message arrives by DELIVER (fan-out skips only the sending device, `fanout.go:55-57`), `markOwnRead` (`engine.ts:398-399`) | Interleaved by commit (seq) order | No cross-device "typed order"; clientMsgId cannot collide across devices (race-cases R1 update) |
| 13 | Attachment still uploading | `pump` returns at an attachment that is unsaved or `uploading` (`engine.ts:126`); attachment waits for its save (`engine.ts:491`) | Head-of-line blocked: later texts in that conv wait | Order kept (texts never overtake the attachment) | A1: a failed non-quota attachment save leaves a hidden `uploading` entry that blocks the chat (Notion race-cases) |
| 14 | Recall | Server: recall is a SEND with `kind:"recall"`, gets dedupe + dev_seq order (`proto/messages.go:79-82`), locks target (`messages.go:133-146`) | Frontend never sends recall (no `kind` in send command, `adapters/server/engine.ts:83-89`) | Frontend wire schema drops `kind`/`ref_seq`/`recalled` (`protocol.ts:36-54`), so a recall row would be stored as an ordinary message at its seq (inference) | Not supported in frontend. Go terminal client/DeskFlow side not checked |
| 15 | Edit | No edit in protocol (grep of `backend/internal/contract/proto` finds none) | n/a | n/a | Missing |

### Inferences
- Without the server dev_seq check, rows 4, 6, 7, 8 and 5's renumbering are where a single sender's typed order could break (head refused while a later SEND succeeds; old socket/first core still committing after a resend). Rows 1-3, 9-12 are unaffected because receive order is purely server `seq`.
- Row 14 means recall ordering is untested end to end in the shipped frontend.

### Gaps
- No runtime check of any row; rows 7 (R2), 8 (S1/R1) and 13 (A1) come from code reading and the Notion sweep, with S1 and A1 hand-checked there.
- Whether the DeskFlow/terminal client implements recall display was not checked.

## Summary for a "client-side only ordering, server does not enforce" design

### Takeaway
What exists is entirely a server-enforced scheme. A client-only design would need several pieces that are currently **missing**: durable per-conversation numbering on the client (frontend), sender ordering metadata on the wire to receivers, a receiver-side reorder/hold buffer and gap policy, and a rule for failed/retried messages.

### Cited Findings
- Exists [built]: per-conv outbox + window 8 + go-back-N (engine.ts:22, 120-161); per-socket serial SEND relay (server.go:296-303, 361-374); server `dev_seq` gate + unique index (messages.go:120-131; 001_init.sql:63-77); display by server `seq` (history-model.ts:50-67); dedupe by `(user, device, client_msg_id)` (messages.go:76-78).
- Proposed only: S1 fix, R1 fixes, send timeout, server "bench" reorder buffer, S2/S3 fixes (sources in Q5, Q1).
- Missing: no doc or code proposes moving ordering to the client; `proto.Message` has no `dev_seq`/`inc`/`client_msg_id` (messages.go:114-144); frontend `dev_seq`/`inc` not persisted (engine.ts:36-39); frontend ignores `expect` (adapters/server/engine.ts:50-57); no receiver-side buffering by sender sequence anywhere.

### Inferences
- The guarantees that would remain without the server check: per-member consistency (single `seq`), no duplicates (dedupe), and per-socket FIFO of SEND frames. Lost: "sender's typed order survives refusals, failover and reconnect" — the exact property ZL-M2 and the inc column (review 2 finding #1) were added for.

### Gaps
- No measurements of out_of_order frequency, resend overhead, or reorder frequency exist in the repo.
