# Reaction sync with row versions: design and trade-offs (30 Nov 2026)

**Short version.** There are two actions: `+1` (one tap on an icon) and `clear` (remove all my reactions on a message). The client draws a tap at once, writes it to a small local outbox, and sends a batch every 100 ms tagged with `(device, seq)`, retrying until the server ACKs. The server skips any `(device, seq)` it already applied, updates my row in `message_reactions` (one row per person per message), bumps that row's `ver`, and pushes the whole row to every online member device. Receivers keep a row only if its `ver` is newer, so duplicates and out-of-order pushes are harmless. The server never drops a push silently: if it can't deliver, it closes the connection. A device that reconnects pulls changed rows by time (`getReactChanges {since}`), visible chats first, without animation. There is no per-chat counter, no reaction log and no gap fetch.

Status: chosen 30 Nov after the requirements below. Replaces the "live `+1` + snapshot" draft and the `react_pts` design (`2026-11-30-reaction-react-pts-tradeoffs.md`). Nothing built yet.

**Requirements**
- **R1 Multi-device sync:** no lost or duplicate reaction; convergence p95 ≤ 1 s.
- **R2 Offline → online:** catch-up without lag; no animation replay for old reactions; no reaction received while offline is lost.

---

## 1. Data model

| Where | What | Notes |
|---|---|---|
| Server `message_reactions` | One row per (message, person): `conv`, `msg`, `uid`, `set {icon: count}`, `ver`, `updated_at` | Source of truth. Index `(conv, updated_at)` for the reconnect pull |
| Server `react_device_seq` | Last applied `seq` per device | Dedupe; tiny |
| Server `react_unread` | One row per (user, chat): newest `+1` someone else put on **my** message | Badge |
| Client reaction rows | Same rows as the server (`uid`, `set`, `ver`) per loaded message | Drawn as totals + "who reacted" |
| Client `react_outbox` | Unsent / un-ACKed batches: `seq`, `conv`, ops | Survives restart; deleted on ACK |
| Client `react_seq` | Next `seq` for this device | Saved with the outbox, only grows |
| Client `react_since` | Server time of the last finished reconnect pull | One per device for all chats |
| Client `react_unread` | Copy of the server rows | Badge on the chat row |

---

## 2. Sending (R1: no loss)

1. **Tap.** Apply locally (`+1` adds to my set; `clear` empties it), redraw at once.
2. **Outbox.** Add the op to the open batch for that chat. Every **100 ms** the batch is closed, given the next `seq`, and written to `react_outbox` in one local write.
3. **Send.** `REACT {conv, device, seq, ops: [{msg, op, icon}]}`. One batch in flight per device; the next waits for the ACK.
4. **ACK** `{seq, rows: [{msg, set, ver}]}`: delete the batch from the outbox; replace my rows if `ver` is newer.
5. **No reply / error / offline.** Keep the batch, resend the **same** `seq` on retry or after reconnect. Never drop a tap, no item cap per batch (extra ops wait for the next batch).
6. **App start.** Send whatever is left in the outbox before new batches.

---

## 3. Server (R1: no duplicate)

One small transaction per batch:
1. Check membership, rate limit, message exists.
2. `seq ≤ last seq` for this device → already applied: reply with the current rows, stop.
3. For each op: upsert my row in `message_reactions`: `+1` adds, `clear` empties; `ver += 1`; `updated_at = now`.
4. `+1` on someone else's message → upsert that author's `react_unread` for the chat.
5. Save `last seq` for the device. Commit.
6. ACK the sender. Push `{conv, msg, uid, set, ver, added[]}` to every online device of every member (including my other devices).

**Push rule.** A push is never dropped silently. If a device's send buffer is full or a write fails, the server closes that connection; the device reconnects and pulls (§5). TCP keeps everything else in order.

**Hot spots.** Each person has their own row, so 50 people reacting to one message touch 50 rows, not one. One person spamming hits one row, once per 100 ms batch.

---

## 4. Receiving live (R1: convergence)

1. Push arrives → compare with the local row for `(msg, uid)`.
2. `ver` newer → replace the set, redraw. Older or equal → ignore (duplicate or late).
3. **Animate only if** the push is live, its `ver` is newer, the device is caught up (§5 done for this chat), and the message is on screen. `added[]` says which icons to play.
4. `+1` on my message from someone else → set the local `react_unread`.

Budget: 100 ms batch + RTT + small transaction + push ≈ 300 ms p50, well inside 1 s.

---

## 5. Offline → online (R2)

**Order on reconnect**
1. Connect.
2. `pts` `getDifference` (messages first).
3. **Step 1:** `getReactChanges {since: react_since − 10 s}` → `{now, chats: [{conv, last_updated}], react_unread[]}`. Cheap: one row per changed chat. Badges show at once.
4. **Step 2, visible first:** for the open chat and the chats visible in the list, `getReactRows {conv, since, after}` in pages of 500. Each page is written locally in one transaction; only visible messages redraw.
5. Send the outbox (§2 step 6).
6. **Step 2, rest:** remaining chats in the background, low priority.
7. When every chat is done: `react_since = now`. If anything fails, keep the old `react_since`; the next reconnect pulls again (applying a row twice is harmless).

**No animation replay.** Pulled rows never animate. A live push for a row the pull already applied has an older or equal `ver` and is ignored. Loading rows at app start never animates.

**Nothing lost while offline.** The pull has no cap; it pages until done. Rows for messages not stored locally are skipped; they come with history. Taps made while offline are in the outbox and go out on reconnect.

**Catch-up without lag.** Step 1 is one small reply; step 2 starts with what is on screen; the rest runs in the background in batched local writes.

---

## 6. Example: one heart in a 50-member group

1. A taps ♥ three times within 100 ms on the PC: drawn at once; one batch `seq 41` with 3 ops goes to the outbox and is sent.
2. Server: `41 > 40`, so apply: A's row on M = `{♥: 3}`, `ver 7`. B wrote M → B's `react_unread` for G. ACK + push `{uid: A, set: {♥: 3}, ver: 7, added: [♥×3]}`.
3. Online devices: `ver 7 > 6` → replace, animate ♥ if M is on screen.
4. The ACK is lost: A's PC resends `seq 41`; server sees `41 ≤ 41`, replies with the same row, no new push. No duplicate.
5. A's phone was offline: on reconnect step 1 lists G; step 2 returns A's row `ver 7` → drawn, no animation.
6. A's PC crashes after tapping ♥ again (`seq 42` in the outbox, not sent): on restart the outbox sends `seq 42`.

---

## 7. Cases

| Case | What happens |
|---|---|
| Many people react at once | Each person updates their own row; no shared hot row |
| Two of my devices at once | Both batches apply to my row in commit order; both devices get the final row (highest `ver`) |
| `+1` on phone, `clear` on PC, same moment | Server commit order decides; every device ends on the same row |
| ACK lost | Resend same `seq`; server skips it and replies with the current rows |
| Push duplicated or out of order | Older or equal `ver` ignored |
| Server can't deliver a push | Connection closed → reconnect → pull |
| App crash / quit / killed with unsent taps | Outbox resends on next start |
| Taps while offline | Kept in the outbox, sent after reconnect |
| Offline for days, 10k changes | Step 1 lists chats; visible chats first; rest in background; no cap |
| Pull fails halfway | `react_since` not moved; next reconnect pulls again |
| Reaction pushed before its message arrives | Row stored by `msg`; drawn when the message arrives, no animation |
| Message recalled | Recall deletes the message's rows and any `react_unread` pointing there; later reactions get `MESSAGE_GONE` and are removed from the outbox |

---

## 8. Trade-offs

**In one line.** Server-owned rows with a version give exact, fast sync without a per-chat counter or log; the price is a write on the send path, a local outbox, and relying on "close the connection instead of dropping a push".

### 8.1 What we gain

- **Meets R1 and R2.** No loss (outbox + retry + close-on-failure), no duplicate (`seq` + `ver`), ~300 ms convergence, silent catch-up.
- **Simple server.** No consecutive counter, no per-chat writer, no reaction log, no gap fetch. A plain small transaction per batch.
- **No hot row.** One row per person per message.
- **Order doesn't matter on receivers.** Full rows + `ver`: any push leaves a device correct.
- **Loose reconnect.** One `since` timestamp per device; pulling twice is harmless.
- **Exact live animations** from `added[]`; none for old reactions.

### 8.2 What we give up

| Cost | When | Impact |
|---|---|---|
| Relies on "never drop a push silently" | A server bug that drops a push without closing the connection | That device stays wrong until its next reconnect; must be enforced and tested |
| Write on the send path | Every batch | One small transaction; ACK needed before the next batch |
| One batch in flight per device | Slow ACK | That device's next batch waits (other devices unaffected) |
| Local outbox | Every batch | One local write per 100 ms while tapping, one delete per ACK |
| No per-tap history | Always | Only current sets are stored |
| Offline reactions don't animate | After reconnect | Counts and badge just appear (required by R2) |
| Reconnect query cost | Every reconnect | Step 1 is one indexed query; step 2 only for changed chats |

### 8.3 Cost (estimates, 50-member group)

S1 = one person, 10 taps in 2 s. S2 = 50 people, one reaction each at the same moment. Pushes per member; multiply by online devices.

| | Today (#230) | `react_pts` design | Live `+1` + snapshot draft | **Row version (chosen)** |
|---|---|---|---|---|
| S1 requests | 10 | ~7 | ~5 | ~10–20 batches (100 ms) |
| S1 rows written | ≈ 510 | ≈ 4 | ≈ 4 | ≈ 10–20 (1 row + seq per batch) |
| S1 locks | 500 `user_pts` | 1 chat counter | 0 | 1 row (mine) |
| S2 rows written | 2,500 | ≈ 100 | ≈ 2–6 | ≈ 100 (50 rows + 50 seq) |
| S2 pushes | 2,500 | ≈ 150 | ≈ 2,500 | ≈ 2,500 |
| Lost / duplicate | No | No | Yes | **No** |
| Convergence p95 | — | ~1 s | Until reopen | **~0.3–0.5 s (to measure)** |
| Server parts | `pts` fan-out | Counter + log + writer + gap fetch | Folder + snapshot | **Upsert + seq + push rule** |

S2 pushes can be cut later by merging one push per member per ~50 ms.

### 8.4 What it costs to build

- Server: `message_reactions` gets `set`, `ver`, `updated_at` + index; `react_device_seq`; `react_unread` (DB proposal, needs approval). `REACT` handler (one transaction per batch), push with `ver`, close-on-failure rule, `getReactChanges` + `getReactRows`.
- Client: outbox table + `seq`, 100 ms batcher, one-in-flight sender with retry, `ver` compare, animation gate, two-step pull with visible-first ordering, `react_unread` badge.
- Remove `react_ops` / reactions in `pts` from #224–#230 and rewrite those tests.

---

## 9. Measuring (`scripts/react-crowd.mjs`)

1. p95 time from tap to every online device of every member showing the same row (R1).
2. Kill connections and the app at random during a flood: zero lost, zero duplicate (R1).
3. Device offline during 10k reactions: time until the visible chat is correct; UI thread never stalls; zero animations from the pull; all rows present after the background pull (R2).

---

## 10. Open decisions

1. Batch interval: 100 ms (proposed) or 50 ms.
2. Merge pushes per member per ~50 ms to cut S2 pushes?
3. Page size 500 and 10 s overlap for the pull.
4. Where the PR goes: new stacked draft on #230, or rewrite #224–#230.
5. DB change (needs approval).
6. Measure the #230 baseline first.

## Sources

- `research_notes/2026-11-19-zalo-multi-reaction.md`, `research_notes/2026-11-19-zalo-reaction-sync-races.md` (reference behaviour).
- Superseded: `research_notes/2026-11-30-reaction-react-pts-tradeoffs.md`.
