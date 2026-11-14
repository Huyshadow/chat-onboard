# Zalo PC vs our proposal: decisions and trade-offs for the MVP (checked 14 Nov 2026)

> **Scope.** The design decisions Zalo for macOS 26.11.10 makes today, limited to what our 6-week MVP needs: message order, send status, history and reconnect, and Reaction Framing. Each row sets Zalo's decision next to our proposal. Zalo was read from the shipped app code, and the key numbers were re-checked against the installed build on 14 Nov 2026. Nothing was run, and Zalo's server was never visible. Our side comes from the proposal page ("Proposal: our message flow and Reaction Framing design", repo copy `2026-11-13-reaction-framing-proposal-full-version.md`). "Demo today" means what is built now.
>
> Notion: https://app.notion.com/p/418c53c1d44c817d910cd000c5b10d92 (child of "Chat Board — DB & Flow (v2, Zalo PC-based)").

## The short version

- **Zalo picks speed over safety.** The user never waits for the disk or the network. We copy that: draw at once, and save and send side by side. Our demo still saves first and sends one message at a time per chat. That is the parallel-send work.
- **Three of Zalo's trade-offs break MVP rules, and we avoid all three.** Zalo can drop a received batch after 3 failed saves, checks duplicates only in memory, and orders messages by timestamp. We keep the cursor and fetch again, dedupe with a database key, and order by a server number per chat. All three are already in our demo.
- **Zalo leans on the phone; we lean on our server.** Zalo fills missing history from the phone. Our server keeps all history, and the client catches up after its cursor. Already in the demo.
- **Zalo's reactions miss most MVP reaction rules.** Taps can be dropped, failures are never corrected on screen, missed reactions cannot be fetched, and counts can drift. Our proposal uses one shared frame with a revision, server confirmation, a stable `op_id`, and catch-up by cursor. Reactions are not built yet; the 19 Nov prototype is.
- **Where we are behind Zalo: speed.** Parallel send, an offline chat list and merged reaction events are proposed but not built. Nothing has been timed on either side.

## Messaging: order and send status

MVP rules: the backend saves messages in order; the app shows a basic send/ACK status; stable ids make sure retries never duplicate.

| Zalo's decision | Zalo gains | Zalo pays | Our proposal |
| --- | --- | --- | --- |
| Draw the bubble, save a temporary row and send, all at once. Nothing waits | The bubble shows at once. No disk wait before the request | The server can accept a message whose temporary row was never saved. Only the server's echo repairs it | **Copy.** Draw, save to `outbox` and SEND at the same time. Demo today: draws at once, but saves first and then sends |
| Many sends to one chat in flight together (HTTP, one queue per server domain, up to 13 when the server turns it on) | Fast typing never waits for an answer | No order between sends in flight. A retried message lands behind newer ones | **Copy the speed, keep the order.** Many sends in flight, each with `dev_seq`. The server refuses N before N-1 (`out_of_order`) and the app resends. Demo today: one send at a time per chat. The server check already exists |
| Sort messages by time, then id. Keep your own send time if within 2 minutes of the server's; nudge a friend's message to "your time + 1 ms" | Your bubble never jumps when the server answers | Members in different places can see a different order | **Avoid.** The server gives one `seq` per chat. Time is only the label, shown in the viewer's timezone. In the demo |
| On success or failure, delete the temporary row and insert a new one under the server id | The row's key is the server id once known | Two writes, not one transaction. A crash in between leaves a missing or doubled row | **Avoid.** The pending send stays in `outbox`. `messages` is keyed by server `seq` and written only after the ACK. In the demo |
| Retry a timeout only if the request never left; retry "try later" (error 112) once after 30 s; always the same client id | No double sends | A request that left and got no answer is not retried. Only the echo tells | **Copy the stable id, retry more.** After a reconnect every `outbox` row is sent again with the same `client_msg_id`, and the server stores it once. In the demo |
| Pending sends kept in a `localStorage` list (up to 1000, for 24 h) and resent 2 s after start | A reload does not lose a send | The list lives outside the database and is capped | **Same idea, safer place.** The `outbox` table sits in the same local database and is resent on start. In the demo |

## History and reconnect recovery

MVP rules: a reload never loses server-saved messages; after a disconnect the client gets the messages it missed; no lost or duplicated results.

| Zalo's decision | Zalo gains | Zalo pays | Our proposal |
| --- | --- | --- | --- |
| Show an incoming message and send "delivered" before the local save finishes | The message shows at once; the sender sees "delivered" fast | "Delivered" does not mean "stored on this PC" | **Copy** showing at once (in the demo). "Delivered" is sent after the save, once built. The demo sends no "delivered" today |
| Duplicates checked in memory by sender + client id; the smaller server id wins | No database read on the hot path | The check is empty after a restart | **Avoid.** A database key on both client and server. In the demo |
| A failed save is tried 3 times, 1 s apart, then the batch is dropped and the cursor moves on | The app never gets stuck on a bad batch | Messages are lost with no sign | **Avoid.** The failed `seq` becomes a hole, the cursor stays behind it, and SYNC fetches it again. In the demo |
| All chats share one save queue; incoming batches merged every 100 ms | Fewer writes | A busy group delays every other chat | **Same single queue** (in the demo). Merging is proposed for reaction events. The queue delay is not measured yet |
| Missing history filled from the user's phone, only after set events (first login, overflow, corruption, new device) | The server keeps no history: low cost, low legal risk | Works only while the phone is online | **Different.** Our server keeps all history; the app asks for SYNC after its cursor. In the demo |
| A corrupt local file is deleted, never repaired; history comes back from the phone | Simple, no repair code | History is gone until the phone refills it | **Same shape, different source.** The app shows a "Reset chat data" screen, sets the old file aside, and resyncs from our server. Unsent messages are lost. In the demo, on open only |
| Chat names and the chat list load from local disk with no network | The chat list works offline | — | **Copy.** A new local `conversations` table. Demo today: chat names need the network |

## Reaction Framing

MVP rules: hover is local only; click → pending → server saves → ACK/event → receiver updates → cache catches up; retry without duplicates; handle reconnect, conflicts, too many reactions and missing assets; the usage report counts only successful selections.

| Zalo's decision | Zalo gains | Zalo pays | Our proposal (none built yet; 19 Nov prototype) |
| --- | --- | --- | --- |
| Draw the reaction at once from memory | Instant feedback | None by itself | **Copy.** Shown as pending until the server confirms |
| Batch taps to one chat for 300 ms (up to 10); the 11th tap in that window is dropped | Fewer requests under fast tapping | Taps are lost silently | **Copy the batching, not the drop.** The newest tap replaces the unsent one, with at most one request per 600 ms per message |
| Send without waiting for the answer; one retry, only for "try later", a timeout or no network; never rolled back | Cheap and fast | The screen can show a reaction the server never saved | **Avoid.** `FRAME_SELECT` with an `op_id`. The server answers ACK or REJECT, and the screen ends on the server's answer. A lost answer is resent with the same `op_id` |
| Each user adds counts per icon; the client sums them | "Who reacted" with no server call. Nothing is shared, so there are no conflicts | A repeated event makes a count grow for ever | **Different model.** One shared frame per message with a revision (compare-and-set). A conflict is retried once. Only the member who set the frame may replace or remove it |
| Reactions kept in memory; saved to `localStorage` about every 60 s and to SQLite every 5 min | Few disk writes | A crash loses recent reactions | **Avoid.** A confirmed frame is saved at once, together with `event_cursor`. Pending clicks stay in memory for 19 Nov |
| No way to fetch past reactions; missed ones come only from the socket's offline queue | No extra server endpoint or storage | A reaction missed from that queue is gone | **Avoid.** Every frame change gets an `event_seq`; after a reconnect the app syncs the events after `event_cursor` |
| Animation files cached on the device | Hover and playback need no network | Not checked: what happens when a file is missing | **Copy**, and decode files ahead of time. A missing file shows the static image. No autoplay for receivers |
| Usage counted only on the client, from the local per-user map | No server work | Counts follow the drifting local data | **Avoid.** A server index counts `frame_selected` events that are not no-ops |

## Speed: where Zalo is ahead today

| Zalo's trick | Our demo today | Our proposal |
| --- | --- | --- |
| Save and send together | Saves first, then sends | Parallel send |
| Many sends to one chat at once | One at a time per chat | Parallel send with `dev_seq` |
| Chat list from local disk | Chat names need the network | Offline chat list |
| Merge bursts of incoming events (100 ms) | No merging | Merge reaction events; update the screen once per frame |

Nothing is timed on either side. Proposed measurements: send → bubble, send → ACK (p50/p95), message arrives → shown, and reaction click → receiver display (MVP asks for p50/p95/p99).

## Why Zalo chose this (inferred)

Four forces explain most rows:

1. Very high volume (about 80 million users and 2 billion messages a day) on a cost-constrained company.
2. The phone is the main device. History lives on it, with paid cloud storage on top.
3. Variable networks and modest PCs.
4. Rules that make holding message content on the server a liability.

The MVP has none of the first, second or fourth. Our server keeps all history, so we can afford the safe version of each row.

## Out of MVP scope (not covered here)

- One SQLite file per chat across 17 logical databases. It pays off only at Zalo's size; we use one file.
- End-to-end encryption, rich media, large-group rules such as "seen" being off above 20 members, and the phone-to-PC history copy.

## Still unknown

- What Zalo's server does: whether it orders messages, how long it keeps them, whether it has regional servers. A network capture or Zalo's own docs would settle it.
- Real timings, on Zalo and on our demo. The measurements above would settle it.
- What Zalo shows when a reaction animation file is missing.

## Evidence (installed Zalo 26.11.10, modules from `app.asar`)

- **Send queue** (`3AlX`): `for(;this._running.length<=this.maxConcurrent;)` and `new u(12,this._networkState)` per domain, so 13 at once.
- **Error 112** (chat processor `dThN`): `112===s.error_code` → `setTimeout(…sendMsgObject(…),3e4)`, only for text, photo, sticker and link.
- **Startup resend**: main view (`iKSP`) `setTimeout(()=>this.chatController._retryOldMessages(),2e3)`; in-flight tracker (`FQUQ`) key `sm_tl`, trimmed to `limit_sending_msg`; defaults (`NDmK`) `limit_sending_msg:1e3`, `limit_sending_time:864e5`.
- **Save retry** (storage layer `XS0u`): `u<c?setTimeout(()=>d(u+1),1e3)`, else "setMessage discard list msg" and the cursor is still saved; default `polling_conf.retry_set_message:3`.
- **Receive merge** (`dThN`): throttle `setTimeout(…,100)`.
- **Time window** (`XS0u`): `Math.abs(Number(e.ts)-n)<=12e4` → keep local time, store `serverTs`.
- **Reaction batch**: defaults `send_reaction_config:{batch_time:300,batch_size:10,max_react_list_length:50}`; reaction sender (`WK05`) logs "[reaction] drop reaction" when a batch to the same chat is full; `retryCount>1` gives up; retries only for 112 (1 s), timeout (2 s), no network (on reconnect).
- **Reaction cache** (`ofhN`): `R=3e5` (5 min SQLite flush), `b=300` (queue cap), localStorage save after `6e4` and on `beforeunload`.
- **Reaction endpoints** (`675T`): `/api/message/reaction` (12410), `/api/group/reaction` (12411).
- **Our side**: the proposal page and `2026-11-13-reaction-framing-proposal-full-version.md` (demo state with file and line references).
- Other Zalo rows: `Zalo PC messaging design tradeoffs/` (send D1–D7, receive D1–D9, reactions §1–6, business context §1–6), `zalo-reliability.md`, `zalo-timestamps-and-regions.md`, `zalo-db-broken-at-startup.md`.
