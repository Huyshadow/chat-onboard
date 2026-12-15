<table-of-contents />

<callout icon="💡" color="blue_bg">
**Short version.** The sender's REACT ACK carries only a log seq per op, so it **writes nothing** to the local DB. The tap stays drawn by an **overlay** read from `pending_reacts` (kept with its `ackSeq`), and the ACK **triggers a log pull** that brings the tap in like everybody else's. One writer (the log pull) keeps counts exact. The price is **one extra round trip per tap batch**, which the user never sees. Two real gaps were found: **(A)** an ACK for a closed chat pulls nothing (client fix, ~1 line), **(B)** the server keeps no snapshot, so rows pruned after **7 days** are lost for devices that never read them (DB change, proposal).
</callout>

## 1. How my tap reaches the local DB

```mermaid
sequenceDiagram
  participant P as Page (overlay + pending_reacts)
  participant W as Worker (puller)
  participant S as Server
  P->>P: tap → +1 overlay, save op to pending_reacts
  P->>S: REACT batch (every 500 ms per chat)
  S-->>W: REACT_ACK_BATCH {client_react_id, seq} · no counts
  W->>P: ACK result (postMessage)
  P->>P: ACKed → keep row + save ackSeq (never resent)<br/>rejected → remove row + clear overlay
  W->>S: GET /reacts/log?conv&since=react_last_seq
  S-->>W: rows (mine + everyone's) in seq order
  W->>W: 1 tx: fold rows, rev = seq, cursor moves
  W->>P: rev ≥ ackSeq → remove row + clear overlay
```

- The server sends **no SIGNAL to the device that tapped** (`except reaction.Actor`), so the ACK is the sender's only pull trigger.
- A restart between ACK and pull loses nothing: the overlay is rebuilt from `ackSeq` in `pending_reacts`.
- The pull is **per conversation**: one pull brings every message's rows since the cursor, mine and other members'.

## 2. Why the ACK writes nothing

| If the ACK wrote my op… | What breaks |
| --- | --- |
| …and moved `rev` / cursor to my seq 15 | Rows 12–14 of other members are skipped → <span color="red">**lost**</span> |
| …without moving `rev` | The next pull applies row 15 again → <span color="red">**counted twice**</span> |

- The ACK has **no counts**; the local row holds every member's reacts, so there is nothing complete to write.
- **One writer** (the log pull): seq order, each row once, idempotent. ACK and pull race freely without cross-dedupe.
- This is the standard *pending until the server's pull includes it* pattern (Replicache: pending mutation until `lastMutationID` ≥ its id).

## 3. Pull after a thin SIGNAL vs pushing the payload

<table header-row="true" fit-page-width="true">
<colgroup><col width="170" /><col /><col /></colgroup>
<tr><th></th><th>Thin SIGNAL + pull (current)</th><th>Push the payload</th></tr>
<tr><td>Latency</td><td><span color="yellow">+1 RTT (~100–300 ms)</span>, hidden by the overlay</td><td><span color="green">lowest</span></td></tr>
<tr><td>Server work per tap</td><td>tiny push × devices; reads only from devices that pull</td><td>full payload × every online device</td></tr>
<tr><td>Storm, big group</td><td><span color="green">SIGNALs fold: 100 taps ≈ a few pulls/device</span></td><td><span color="red">100 payloads × every device</span></td></tr>
<tr><td>Closed chats</td><td>lazy background pull, 1 job/s, deduped per chat</td><td>payload sent anyway, mostly wasted</td></tr>
<tr><td>Missed push</td><td>same pull recovers</td><td><span color="red">still needs a pull</span> → two paths</td></tr>
<tr><td>Correctness</td><td><span color="green">one writer</span></td><td>two writers: dedupe, order, gaps</td></tr>
<tr><td>Mobile / metered</td><td>only bytes for chats you look at</td><td>bytes for everything</td></tr>
</table>

<callout icon="🧭" color="gray_bg">
**How the table was built.** Take one event (a tap) and follow it through both designs, asking the same questions each time: *how fast* (latency), *who pays and how many times* (work × devices), *what if it happens 100× at once* (storm), *what if nobody is looking* (closed chat), *what if a step is lost* (missed push), *who writes the DB* (correctness), *who pays the bytes* (mobile). Each row is one question. A design wins a row when its answer doesn't grow with members, taps or failures.
</callout>

**Verdict:** <span color="green">**keep the pull**</span>. Pushing the payload only wins on latency the user doesn't see. Middle ground for later: attach rows to the SIGNAL when small **and** the server sends `prev_seq` (seqs have holes, so the device can't detect a gap otherwise). Protocol change, not needed now.

## 4. Cost of the extra round trip and the log

- **Per tap batch:** ~1 extra `GET` per chat, merged with any SIGNAL pull already owed. Max one pull in flight per chat, ≥ 100 ms apart → **≤ 10 pulls/s per open chat**.
- **Many chats:** closed chats go on the background queue, 1 job/s, paused while an open chat pulls. Worst case **N requests** for N active closed chats; the last chat's "X reacted" line waits ~N seconds (opening it pulls at once).
- **Log weight:** ~**120 B/row** on the wire (500 rows ≈ 60 KB). The heavy side is reads: every device pulls every row → *taps × devices*. 1,000 members × 1,000 taps ≈ 1M row reads (~120 MB total). Storage stays bounded by the 7-day prune.
- **Limits already in place:** device bucket + `rl:react:acct:{user}`, merge before flush, pages of 500, deduped background catch-ups.

## 5. Gaps found

<table header-row="true" fit-page-width="true">
<colgroup><col width="60" /><col /><col width="150" /><col width="170" /></colgroup>
<tr><th>#</th><th>Gap</th><th>Fix</th><th>Status</th></tr>
<tr><td>A</td><td>ACK for a **closed** chat: `acked()` returns early, no pull. The tap waits for reopen / reconnect / 24 h sync, and the 1-day pending TTL can drop it first.</td><td>closed → `queueClosed(conv)`, as `signal()` does</td><td><span color="yellow">prompt ready, client only</span></td></tr>
<tr><td>B</td><td>Server keeps **no counts**; log pruned after 7 days; `RESYNC_REQUIRED` only re-reads from log start. Device offline > 7 d before pulling, or a new device → older reactions <span color="red">never show</span>.</td><td>prune job folds rows into a per-message snapshot; resync = snapshot + log after</td><td><span color="red">DB change → proposal</span></td></tr>
<tr><td>C</td><td>`pending_reacts` save failures, corrupt JSON and dropped invalid ops are **silent**.</td><td>log `react.pending_save_failed` / `_corrupt` / `_dropped_invalid`</td><td><span color="yellow">prompt ready, client only</span></td></tr>
<tr><td>D</td><td>Closed-chat catch-ups are 1 request per chat (N).</td><td>multi-chat log endpoint (≤ 20 chats/call)</td><td><span color="gray">server + protocol, later</span></td></tr>
</table>

Not a gap: tapping 100 times then 7 quiet days while online. The ACK pulls at once, the device holds the rows before the prune, and prune is by row age, not chat activity.

Not worth it: syncing state from another device of mine on resync. It needs that device online and fully pulled, can't be verified by the server, and doesn't help a one-device user. The server snapshot (B) covers every case.

## 6. Pending storage (desktop)

- Every tap is written to localStorage **synchronously**. A crash right after a tap loses nothing.
- Only **one window** on desktop (`requestSingleInstanceLock` + one `BrowserWindow`), so no cross-window overwrite.
- Within a session, a failed save keeps ops **in memory**; the batch is resent until ACK (backoff ≤ 30 s), and the server dedupes by `client_react_id`.
- Only loss window: **restart before ACK while localStorage is broken**. Rare, so logging (C) is enough.

## 7. Diagram fix (Reaction Seq, frame 3)

1. ACK arrow: "ACK → keep seq per client_react_id (no DB write)"
2. Page arrow: "ACKed → keep row + save ackSeq · rejected → remove row + clear overlay"
3. Add: "ACK → pull log (open: now · closed: background)"
4. Overlay arrow: "pull done (rev ≥ ackSeq) → remove row + clear overlay"
5. Delete the stray grey dashed line and the floating orange diamond.

<toggle heading="h2">
Evidence (code on origin/main 5d89ed6e)

- ACK writes nothing, pulls: `frontend/src/chat/session-wiring.ts:327-331`; `frontend/src/chat/application/engine/engine-acks.ts:86`
- ACKed op kept with `ackSeq`: `frontend/src/renderer/features/chat/application/reactions/react-lane-ack.ts:58-63`; lane states A8/A9: `react-lane.ts:15-18`
- Closed-chat ACK ignored: `frontend/src/chat/application/reactions/react-pull.ts:533-539` (`if (!open.has(conv)) return;`), test "an ACK for a chat that is not on screen pulls nothing"
- Closed SIGNAL → background catch-up: `react-pull.ts:518-523`, `queueClosed` at `:488`
- Queues: `frontend/src/chat/application/reactions/react-queues.ts` (background 1 job, `REACT_BACKGROUND_GAP_MS = 1000`)
- No SIGNAL to the actor: `backend/internal/core/application/reaction/service.go:177`
- Server keeps no counts: `backend/internal/core/adapters/postgres/frames_apply.go:53`
- 7-day log, RESYNC: `backend/internal/core/adapters/postgres/react_log_prune.go:11-18`; `backend/internal/contract/proto/reacts.go:88-104`
- Pending store: `frontend/src/renderer/features/chat/application/reactions/pending-reacts.ts`; TTL `PENDING_REACT_TTL_MS = 86_400_000` (`frontend/src/shared/limits.ts:90`)
- Single window: `frontend/src/main/startup.ts:56`; `frontend/src/main/adapters/windows/main-window.ts:24`
</toggle>
