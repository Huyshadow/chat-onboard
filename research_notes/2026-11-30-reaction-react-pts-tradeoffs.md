# Reactions on their own log, sent as batches: trade-offs (30 Nov 2026)

**Short version.** Reactions leave the per-user `pts` log. Each conversation gets its own reaction counter, `react_pts`, and its own short log, `react_log`. The client does not send every tap. It waits 300 ms and sends one batch per message: the net change since the last batch (`delta`, emoji → +n/−n), the emojis I removed completely (`cleared`), and its device id and sequence number. The server keeps one row per person per message, adds the delta to it, and skips any `(device, seq)` it has already applied. So a lost batch is resent safely, and taps from two of my devices add up. It merges whatever batches are waiting into one write and one push per member. What we give up: single taps are not recorded, a device that comes back after hours offline adds its old taps late, and an animation or notification can be skipped when an event arrives late. Nothing is built yet; this page records the decisions and their costs.

Status: design agreed in discussion, not built. Phone archive (§13) is future work. §3 compares batch vs per-tap events, §14 compares with Zalo PC, §15 sums up the trade-offs. Changed 30 Nov: the batch carried my full set (`my_set`, last write wins between my devices); it now carries a delta deduped by `(device, seq)`, so two devices add up (§4).

---

## 1. How it works

1. **Tap.** The bubble redraws at once. The client adds the tap to a pending delta for that message in memory.
2. **Send.** After 300 ms: `REACT_BATCH {conv, server_id, device, seq, delta, cleared[]}`. One batch in flight per device; `seq` only grows.
3. **Server.** Batches for one conversation wait in that chat's write queue. The writer takes all of them and runs one transaction:
   - skip a batch whose `seq` is not above the last applied `seq` for that device (reply with the same ACK)
   - add `delta` to my row in `message_reactions`, clamp each count to 0..cap, set every `cleared` emoji to 0
   - `react_pts += N` once
   - write N rows to `react_log (conv, react_pts, actor, device, server_id, added, removed, set)`
   - after COMMIT: `REACT_ACK {seq, react_pts, set}` to each sender (`set` = my full set on the server)
4. **Push.** One merged push per online member per round: `REACT_EVENTS {conv, from, to, events[]}`.
5. **Receive.** Apply in `react_pts` order. A gap triggers `getReactDifference(conv, since)`. `added[]` drives the animation and the "someone reacted to your message" badge. Every event carries the person's full set, so receivers draw from it instead of adding numbers themselves.

---

## 2. Separate `react_pts`, one per conversation

**Decision.** `pts` stays for messages. Reactions get `react_pts`, one counter per conversation.

| Option | Write per batch in a 50-member group | Locks | Client cursor | Verdict |
|---|---|---|---|---|
| Shared `pts` (today, #230) | 50 log rows | 50 `user_pts` locks | none extra | Too costly |
| `react_pts` per user | 50 log rows | 50 counters | 1 | Same fan-out, at batch rate |
| Queue per device | 50 × devices rows | none | 1 per device | Most rows |
| **`react_pts` per conversation** | **1 log row** | **1 counter, merged per round** | **1 per conversation** | **Chosen** |

**Cost.** Each device keeps one small cursor per conversation (1,000 chats → 1,000 cursors). The server stores nothing per device except the last `seq`.

**What we give up.** Messages and reactions are now two ordering domains, so a reaction can reach a device before its message (§11).

---

## 3. Batch of deltas with device dedupe, not one +1 event per tap

**Decision.** Every 300 ms (fixed) the client sends one net delta per message (emoji → ±n) plus `cleared[]`, tagged with `(device, seq)`. Not one `+1` event per tap, and not my full set.

There are really three choices here:
- **When to send:** each tap at once, or wait and send a batch.
- **What to send:** a delta, or my full state on that message.
- **Who keeps the total and who dedupes:** clients adding up events, or the server with a per-device `seq`.

| | A. One `+1` event per tap, sent at once | B. Batch of `+1` items, clients add up (Zalo) | C. Batch with full state (`my_set`) | **D. Batch of net deltas + `(device, seq)`, server total (ours)** |
|---|---|---|---|---|
| Requests for 10 fast taps | 10 | 1 (up to the batch cap) | 1 | 1 |
| Server rows / pushes per burst, 50-member group | 10 × 50 | 10 items, one event each | 1 log row, 1 push per member | 1 log row, 1 push per member |
| Lost event | Count too low forever | Count too low forever | Fixed by the next batch or the set on load | Sender resends same `seq`; receivers fix by gap fetch or the set on load |
| Same event twice (retry, echo) | Count too high forever unless deduped per tap | Too high once the dedupe filter expires | Harmless | Harmless: `seq` already applied |
| Two of my devices in the same second | Add up | Add up | **One device's taps lost** (last write wins) | Add up |
| Remove an emoji | `-1` events; late `-1` can wipe newer adds | Same | Set replaces | `cleared` sets it to 0, in server order |
| Device back after hours offline | Old taps added | Old taps added | Needs a stale guard or it overwrites newer state | Old taps added late (what was actually tapped) |
| Receiver knows what to animate | Yes | Yes | Yes, from `added[]` | Yes, from `added[]` |
| Per-tap history ("who tapped when") | Yes | Yes | No | No |
| Taps that only passed through (❤️ → 😂 → ❤️) | Seen by everyone | Seen by everyone | Never seen | Never seen (net delta is 0) |
| Delay before others see it | Lowest (~RTT) | +300 ms | +300 ms | +300 ms |
| Extra rules | Per-tap id | Dedupe filter | Stale guard | Clamp 0..cap, one batch in flight per device |

**Why D.**
- Resending is safe: the server skips a `seq` it already applied, so retry needs no merge logic.
- The server owns the total and sends the full set back, so a client can never keep a wrong count.
- Taps from my two devices add up; nothing is lost between them.
- `added[]` tells receivers exactly what to animate or notify.
- One spam burst becomes one batch, one write, one notification.

**What we give up.**
- No per-tap history.
- Taps that only passed through are never seen by anyone.
- Others see my reaction ~300 ms later than with A (same as B and Zalo).
- A device that was offline adds its old taps when it comes back.
- The rate limit counts batches, plus a cap per person on the count.

**Why not A or B.** Without server dedupe and a server total, a dropped or repeated `+1` leaves counts wrong permanently. A also sends 10× the writes and pushes during spam (the 25 Nov spam run took ~20 s to settle with one op per 600 ms).

**Why not C (our earlier choice).** Full state is idempotent without a `seq`, but between my own devices the later set wins and the other device's taps are lost. Once the server dedupes by `(device, seq)`, deltas are just as safe and keep both devices' taps.

---

## 4. Checks per user and per device

**Decision.** The **user** owns the state (one `message_reactions` row per person per message). The **device** owns ordering and dedupe (`(device, seq)`; each device's `seq` only grows and it has one batch in flight).

| Keyed on | Problem |
|---|---|
| User only | `seq` would have to be shared across devices; two devices sending `seq=5` → one is dropped as a duplicate |
| Device only (state too) | Phone ❤️ + laptop ❤️ would be two separate reactions from one person, and removing ❤️ on one device would leave the other's |
| **User state + device dedupe** | Works: deltas from all my devices land in one row |

**Example: phone and laptop in the same second.**
1. Phone: tap ❤️ → sends `{device: phone, seq: 12, delta: {❤️:+1}}`.
2. Laptop, before it sees the phone's push: tap 😂 → sends `{device: laptop, seq: 40, delta: {😂:+1}}`.
3. Server adds both: my row is `{❤️:1, 😂:1}`.
4. Both ACKs and the push carry `{❤️:1, 😂:1}`; both devices redraw to it.

**Removing.** `cleared: [❤️]` sets my ❤️ to 0 no matter which device added it, so a remove on the laptop also removes the phone's ❤️. A `-1` delta lowers it by one; counts never go below 0.

**Device back after being offline.** Its pending delta is applied on top of the current row, so taps made offline are added late. Its `cleared` still sets that emoji to 0 at the time the server applies it. Odd case: laptop offline with the app open taps ❤️, phone later removes ❤️, laptop reconnects and ❤️ comes back. Decided 30 Nov: keep it (the tap was real, the screen ends on the server set, and Zalo's send queue also retries when back online). Not taken: drop pending deltas older than ~1 min at reconnect, or pull `react_pts` first and drop the delta if that message changed.

**Not taken: full state per person, last write wins (`my_set`).** Simple and idempotent without `seq`, but taps from two devices in the same second overwrite each other. Replaced on 30 Nov.

**Not taken: one set per device, summed per person.** Both devices' taps stay too, but it needs one row per device per message and "remove my ❤️" has to clear it on every device row.

---

## 5. Chat list order and the hot message

**Decision.** Reactions never move a conversation in the chat list. The list stays ordered by the last message.

- A reaction from someone else on **my** message sets `react_unread` (one row per conversation, newest wins). It shows as a badge on the chat row wherever it sits, and opening the chat clears it.
- Reactions on other people's messages set nothing.
- A message that gets many reactions but no new messages sinks in the list. The person learns about it from the badge and one merged notification, not from the list jumping around.

**Not taken:** "a reaction on my message bumps the chat". The list would jump during reaction spam.

---

## 6. Fifty people reacting at once

1. Each client already sends about one batch.
2. The REACT rate bucket (device + account window) checks each person.
3. The per-chat writer merges whatever is waiting: 50 requests → about 2–3 transactions instead of 50.
4. One merged push per online member per round: about 150 pushes instead of 2,500.
5. The message author gets one notification and one badge.

**Note.** If the per-chat write queue does not exist in code yet, it is new work. Numbers above are estimates; no 50-member flood has been measured on this stack.

---

## 7. A lost batch

| Lost at | Who notices | Recovery |
|---|---|---|
| Client → server | Sender: no ACK | Resend the same batch with the same `seq`; newer taps wait for the next batch |
| Server dies before COMMIT | Sender: no ACK | Resend; nothing was written |
| ACK lost after COMMIT | Sender: no ACK | Resend; server sees the `seq` already applied, returns the same ACK, no new event, no second trigger |
| Push to a receiver lost | Receiver: `react_pts` gap | `getReactDifference(conv, since)` |
| Receiver offline > 7 days | Receiver: `since` older than the log | Fetch sets when the message loads |
| Sender app killed within ~300 ms | Nobody | Tap lost (pending delta is in memory only) |

**Unsent taps stay in memory, not in the client DB.** A crash within about 300 ms loses that tap. Saving pending to disk would survive crashes but adds a write per batch, and the device would also have to save its `seq` so a resend after restart is not applied twice.

**What can still be missed.** After a gap fetch or a load, counts are right but no animation or popup fires for those changes. The badge can still be set if the message is mine.

---

## 8. Message recalled while reactions are in flight

**Delete for me** is local: others still see the message and its reactions.

**Recall (delete for everyone)** is decided by the message row lock on the server:

| Commits first | Result |
|---|---|
| Recall | The reaction gets `MESSAGE_GONE`; no log row, no push; the sender removes its optimistic draw |
| Reaction | Written and pushed; the recall then deletes the message's `message_reactions` rows |

**On the client** (recall comes through `pts`, reactions through `react_pts`, so either can arrive first):
- Message already recalled locally → drop the reaction, still advance `react_pts`.
- Recall arrives → clear the reactions on that message, drop any pending send, clear `react_unread` if it points there.

**What we give up.** A reaction can flash for up to about 1 s before the message turns into "recalled", and the author's popup may already have fired. Making this perfect would need recalls and reactions in one log, which is what we just split.

---

## 9. Many devices

| Case | Sending device | My other device | Other members |
|---|---|---|---|
| I react | Draws at once; ACK gives `react_pts` and the final set | Push with `actor = me`: draws as mine, no animation, no popup | Apply and animate |
| Device was offline | — | Pulls from its cursor, or reloads sets after 7 days | — |
| Two of my devices at once | Both deltas added; redraws from the pushed set | same | See the combined set |
| Recall | Via `pts` | Via `pts` | Via `pts` |
| I open the chat | Sends `react_read` | Gets it via its `pts`; badge cleared | — |

All devices apply the same `react_log` in the same order, so they end with the same sets. The server's current set, loaded with the message, is the safety net. Cost: the sender gets its own event back and skips it by `(device, seq)`.

---

## 10. What is stored

| Where | What | How long |
|---|---|---|
| Server `message_reactions` | My current set per message (one row per person per message) | Forever; source of truth |
| Server `react_log` | One row per batch | 7 days |
| Server dedupe | Last applied `seq` per device | Forever, tiny (replaces per-tap `react_ops`) |
| Client DB | Sets of loaded messages, `react_pts` per conversation, `react_unread` | Like messages |
| Client memory | My unsent delta per message, my next `seq` | Until ACK |

**No longer stored:** `react_ops` per tap forever, `react` rows in every member's `user_updates`, per-device queue rows.

---

## 11. Reaction arrives before its message

The server order is always right: a reaction can only be written for a committed message (row locked, picker disabled until ACK). The two pushes travel separately, so on a device the reaction can overtake the message:
- live: the reaction round is faster than the message fan-out;
- the message push was lost and is waiting on the 500 ms gap timer;
- reconnect pulls run in the wrong order.

**Fix (client only).**
- On reconnect: `pts` `getDifference` first, then the `react_pts` pull.
- If `server_id` is newer than the newest message I have for that chat: hold the event in memory (cap ~200) for up to ~2 s or until the `pts` sync for that chat finishes. Message arrives → apply and fire the trigger. Timeout → drop it, advance `react_pts`; the set comes with the message.
- Older message not loaded yet: ignore; the set comes on load.

**What we give up.** If the message takes longer than ~2 s, counts are still right but that trigger is skipped.

---

## 12. Cost (estimates, 50-member group)

S1 = one person, 10 taps in 2 s. S2 = 50 people, one reaction each at the same moment.

| | Today (#230, per tap into `pts`) | Per-tap deltas, fire-and-forget | Ours |
|---|---|---|---|
| S1 rows written | ≈ 510 | ≈ 50–100 | ≈ 4 |
| S1 `user_pts` locks | 500 | 0 | 0 |
| S1 pushes | 500 | ≈ 50–100 | ≈ 100 |
| S2 rows | 2,500 | ≈ 2,500 | ≈ 100 |
| S2 pushes | 2,500 | ≈ 2,500 | ≈ 150 |
| Stored forever | `react_ops` per tap | dedupe per tap | 1 row per person per message + last `seq` per device |
| Counts can go wrong for good | No | Yes | No |
| Build cost | Done | About the same as ours | Protocol v10, merged writer, `react_log` migration, client send lane, cursor per conversation, test rewrite (#224–#230) |

To be measured with `scripts/react-crowd.mjs` before and after the change.

---

## 13. Future: phone as the long-term store

Not built now. `message_reactions` stays on the server with no prune.

When a phone client exists:
- Server keeps `react_log` and `message_reactions` only for a recent window; a prune job deletes older rows.
- The phone keeps every reaction set forever.
- Desktop and web ask the phone (through the server) for reactions on old messages.
- A new tap on an old message still works: receivers merge that one person's row.

Trade-offs: bounded server storage, against old reactions being unavailable when the phone is offline, and lost if the phone is lost without a backup. Needs a primary-device role and a phone → desktop relay protocol. Fits with the postponed "server as broker / device queue" work.

Open for later: server window length, what desktop shows when the phone is offline, backup.

---

## 14. Compared with Zalo PC (26.11.10)

Zalo PC also batches `+1` items, and receivers add them up on their own. We keep the "add up" idea but net it per message, dedupe it on the server by `(device, seq)`, and let the server own the total. So the difference is not "batch or not", it is "who keeps the total and who dedupes".

| Axis | Zalo PC | Ours | Who wins / cost |
|---|---|---|---|
| Send | Memory `sendQueue`: 300 ms, max 10 items per batch, 3 taps = 3 items | Memory pending delta: 300 ms, one net delta per message | Same idea; ours is one item per message |
| Tap 11+ in a full batch | Dropped, but still drawn (screen and server disagree) | Folded into the next delta; never dropped | Ours |
| Failed batch | One retry only for 112 / timeout / offline; any other error drops the batch; screen never rolled back | Resend the same `seq` until ACK; server skips it if already applied | Ours, at the cost of ACK handling |
| App killed before send | Lost | Lost (~300 ms window) | Same; both accept it (no outbox) |
| Server total | None seen; clients add `+1` events and compute totals locally | `message_reactions` is the source of truth, sent back in every ACK and push | Ours |
| Same event twice | Duplicate filter `cliMsgId_idTo_uidFrom`, kept ~5 min / 1000 entries; a late duplicate raises the count forever | Last `seq` per device, never expires | Ours |
| Own echo after restart | Counted twice on my own device | Skipped by `(device, seq)`; even if drawn, the set is the server's | Ours |
| Add vs remove across batches | A late `-1` wipes newer adds (no time check) | `cleared` applied in server commit order; later adds stay | Ours |
| Ordering | Arrival order, no counter | `react_pts` per conversation, gap → `getReactDifference` | Ours, costs a cursor per conversation |
| Reaction before its message | Parked in memory, re-checked 3× every 10 s once, kept until restart | Held ~2 s (cap ~200) or until `pts` sync; then dropped, set comes on load | Zalo keeps the trigger longer; we never keep wrong counts |
| New device / lost DB | Reaction API has only 7 entries; old reactions mostly gone | Sets come with the message; `react_log` 7 days for live events | Ours |
| Local saving | localStorage every ~60 s, SQLite lazily (5 min / 300 rows / logout) | Client DB with the message, like messages | Ours is simpler; Zalo saves fewer writes |
| Per-tap history | Yes, each `+1` | No | Zalo |
| Two of my devices at once | Both `+1`s add up | Both deltas add up | Same |
| Latency | ~300 ms | ~300 ms | Same |
| Server load in spam | One event per tap fanned out | One row per batch, one merged push per member | Ours |
| Rate limit | Client only batches; server limit not visible | Server REACT bucket + `RATE_LIMITED` + count cap | Ours, more server work |

**In short.** We keep Zalo's shape (draw at once, batch `+1`s in memory for 300 ms, no outbox, accept losing a tap on a crash) and add three things: one net delta per message, server dedupe by `(device, seq)`, and a server-owned total sent back to everyone. That removes Zalo's "wrong forever" cases. The price: no per-tap history and a server that owns the truth (new tables, ACKs, a `seq` per device, a cursor per conversation).

---

## 15. Trade-off summary for this approach

**What we gain**
- Counts can never stay wrong: the server set is the truth, and every batch is applied once.
- Taps from two of my devices add up; nothing is overwritten.
- 50-member spam costs ~100 rows and ~150 pushes instead of ~2,500 each.
- No `user_pts` lock storm; `pts` stays clean for messages.
- Retry is trivial: resend the same `seq`.
- Same ~300 ms latency as Zalo.
- Chat list never jumps on reactions; one badge for reactions on my messages.

**What we give up**
- Per-tap history and in-between taps.
- A device back after hours offline adds its old taps late.
- A second ordering domain: reactions can arrive before their message or after its recall (§8, §11).
- Animation/notification can be skipped after a gap, reload, or >2 s early arrival (counts still right).
- Up to ~1 s of a reaction on a just-recalled message.
- Unsent taps in memory are lost if the app is killed within ~300 ms.
- One batch in flight per device: a slow ACK holds that device's next batch.

**What it costs to build**
- Protocol v10 (`REACT_BATCH`, `REACT_ACK`, `REACT_EVENTS`, `getReactDifference`).
- New tables / migration: `react_log`, `react_pts` per conversation, last `seq` per device, `react_unread` (DB proposal, needs approval).
- Per-chat merged writer (new if the write queue doesn't exist yet), with clamp 0..cap and `cleared`.
- Client: send lane (one batch in flight per device, growing `seq`), cursor per conversation, early-reaction hold map.
- Rewrite of tests in #224–#230; measure with `scripts/react-crowd.mjs` before and after.

---

## 16. Open decisions

1. Server merge window: fixed (e.g. 50–100 ms) or "whatever is waiting".
2. `delta` as emoji → ±n plus `cleared[]` for remove-all (keeps "tap ❤️ 5 times = 5"). Recommended yes.
3. Protocol bump to v10.
4. Where the PR goes: new stacked draft on top of #230 (recommended) or rewrite of #224–#230.
5. Measure first: baseline flood on #230 before building.
6. `seq` scope: one counter per device with one batch in flight across all chats (simplest), or one per device per conversation so a slow chat doesn't hold the others.

## Sources

- `research_notes/2026-11-30-reaction-best-effort-handoff.md` (current code paths: `postgres/frames_apply.go`, `delivery/fanout.go`, `postgres/outbox.go`, `tcp/server.go`, `tcp/session.go`, `inbound-queue.ts`). That handoff still describes the queue-per-device plan and is superseded by this page.
- `docs/superpowers/specs/2026-11-26-onboard-v1-design.md` (§6.5, §6.6, §10 item 4: 7-day retention).
- Zalo PC 26.11.10 reaction code, as read in `research_notes/2026-11-19-zalo-multi-reaction.md` and `research_notes/2026-11-19-zalo-reaction-sync-races.md` (§14).
