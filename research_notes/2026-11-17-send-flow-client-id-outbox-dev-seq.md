# Our chat client: how one message is sent (client id, outbox, dev_seq), checked 17 Nov 2026

Main at `31a32ba` (after #196 and #198). Code reading only: nothing was run. Related: `2026-11-16-send-storage-race-cases.md` (R1, R3, R4, S1).

## Short version

- When you press send, the **UI draws the bubble first** (text only, no `clientMsgId` yet) and clears the box. Then the chat worker mints a `clientMsgId`, adds the message to the in-memory **outbox**, starts the save and sends SEND in one tick. Nothing waits for anything else (Zalo-style parallel send).
- `clientMsgId` is the **server-adjusted millisecond**, always at least 1 larger than the last one on this device. The UUID is a different key: the UI's `requestKey`.
- **The outbox is the queue.** Sending only reads it. Only the server's ACK or your Discard removes a message, so a reconnect or restart can resend it safely: the server dedupes on `client_msg_id`.
- **`dev_seq` is given out on the first send**, per conversation, starting at 1 under a random incarnation (`inc`). The server commits a message only if it is the previous one + 1. That allows up to 8 messages in flight with the order kept.
- **A failed send never deletes the saved row.** There is no time limit either: a message that keeps failing stays "pending" forever. Zalo shows "failed" after 30 s.
- Known holes: **R1** (an id can repeat after a crash) and **S1** (endless `out_of_order` after a session reopen). Both are on the race-cases page.

## The ids, side by side

| Id | Made by | When | What it is for |
|---|---|---|---|
| `requestKey` | UI (renderer) | On press | Makes the IPC call safe to repeat: the same key returns the same `clientMsgId` |
| `clientMsgId` | Chat worker | On press | Outbox key, sent in SEND, matched in the ACK, server dedupe key `(user, device, client_msg_id)` |
| `dev_seq` + `inc` | Chat worker, in `pump()` | On first send | Order: the server commits only `last + 1` per `(user, device, inc, conv)` |
| `seq` | Server | On commit | Position in the conversation; what everyone displays and syncs by |

## One message, step by step

```text
UI (renderer), before the worker hears anything
 0. local.sending(requestKey, body)             DRAW pending bubble (ts = Date.now()), clear the box
    access.chat.send(...)                       post to the chat worker

chat worker, same synchronous tick (nothing awaited yet)
 1. submit(): clientMsgId = clock.next()        requestKey → clientMsgId
 2. outbox.set(id, entry)                       memory: the "queue"
 3. persistState() → snapshot taken now, write added to the `writes` chain → Promise, not awaited
 4. changed()                                   posted only after the flush: the page re-reads the DB
 5. pump() → dev_seq/inc given → transmit() → SEND bytes to the socket
 6. await saved                                 first time the code waits

after that, at the same time:
   disk:    IndexedDB (web) / SQLite (desktop) transaction
   network: SEND → server commits → ACK (client_msg_id, seq)

back in the UI: reply { clientMsgId } → local.saved(): the bubble gets its id
on ACK: outbox.delete(id) → store row by (convId, seq) → save → release() → pump() sends the next one
after that save: changed → page re-reads → dropShown() replaces the local bubble with the real row
```

## 1. `clientMsgId`: the server's millisecond

- `next()` = `max(floor(now + offset), last + 1)`. Two sends in the same millisecond, or a clock that goes backwards, still get a new, larger id.
- `offset` = server ts − local clock. It is set from every ACK and incoming message, and a skew over 24 h is ignored. It starts at 0 on every start.
- `last` is saved as `lastClientId`. On start it is raised to the highest id still in the outbox or in recent requests.
- No race while running: `next()` is synchronous, desktop has one chat process, and on web `navigator.locks` lets only one tab own the session.
- The outbox entry's time is `ts = Number(clientMsgId)`. The local bubble the UI draws first uses its own `Date.now()`.
- Hole (R1): a text SEND leaves before its save, so after a crash `last` on disk can be behind what was sent. With the device clock behind the server, the next id can repeat. In the same chat the new message silently gets the old ACK; in another chat it fails with `ErrIDReused`.

<details><summary>Evidence</summary>

- `frontend/src/chat/application/client-id.ts:20-37`: `next()`, `observe()`, 24 h skew cap
- `frontend/src/chat/application/message-submission.ts:74-88`: `requestKey` → `clientMsgId`, reuse on retry
- `frontend/src/chat/session-wiring.ts:137-142`: restore `last`, create the clock
- `frontend/src/chat/application/engine.ts:394, 408`: `observeServerTs` on incoming messages and ACKs
- `frontend/src/chat/browser-runtime.ts:503`: one tab owns the session
- `frontend/src/renderer/features/chat/presentation/components/Composer.tsx:39-57`: draw (`local.sending`), clear, then `access.chat.send`; `local.saved` / `local.refused` after the reply
- `frontend/src/renderer/features/chat/application/conversation.ts:167-183`: local bubble with `clientMsgId: null`, `ts: Date.now()`; `saved` sets the id and calls `dropShown()`
- `frontend/src/chat/session-wiring.ts:169-176`: `changed` is posted only after `store.flush()`
</details>

## 2. The outbox is the queue

- The outbox is a `Map` of `clientMsgId → entry` that keeps insertion order, held in memory and saved to disk.
- `inFlight` (memory only) lists which ids of each chat are on the wire now, at most 8 (`WINDOW`).
- `pump(convId)` walks the outbox from the start. It skips failed entries and entries already in flight, and sends the rest until the window is full. It stops at an attachment that is not saved or still uploading, so order holds.
- `pumpAll()` just runs `pump()` for every conversation that has something in the outbox.
- **Why messages stay:** sending never removes them. On disconnect only `inFlight` is cleared. After reconnect and catch-up, `pumpAll()` walks the outbox again and resends everything still there, with the same `clientMsgId` and `dev_seq`. On restart the outbox is loaded from disk and sent the same way.

```text
before:   outbox = [A, B, C, D]   inFlight = [A, B, C]
ACK A  →  outbox = [B, C, D]      inFlight = [B, C] → pump adds D
drop   →  inFlight cleared; outbox [B, C, D] untouched (memory + disk)
online →  pumpAll(): B, C, D sent again, same ids and numbers
server:   B already committed → dedupe returns its first ACK; C, D commit in order
```

<details><summary>Evidence</summary>

- `frontend/src/chat/application/engine.ts:22, 29, 35`: `WINDOW = 8`, outbox, `inFlight`
- `engine.ts:120-137`: `pump()`
- `engine.ts:163-165`: `pumpAll()`
- `engine.ts:293-315`: `onConnected` / `onDisconnected` clear only `inFlight`
- `engine.ts:406-428`: ACK removes the entry, stores the row, `release()` → `pump()`
</details>

## 3. Save and send at the same time

- This isn't two threads. The worker runs one JS thread, and what overlaps is the waiting: the save is started and its promise not awaited, then SEND is written to the socket.
- `saveState()` takes the snapshot synchronously, so the save always includes the new message. The disk write itself starts on a later microtask, so the SEND bytes leave a little before the transaction opens. Nothing depends on that order.
- **ACK before the save finishes:** its save goes on the same `writes` chain after the first one, so the final state on disk is correct (R3).
- **Crash after SEND, before the save:** the server has the message, and the next SYNC brings it back (R4).
- **Save fails:** a text message is still sent, kept in memory in `notSaved` until a later save works or the ACK arrives. An attachment waits for its save and is never sent without it.

| | Zalo PC | Ours |
|---|---|---|
| Who starts first | Save. Send is queued as `ne.then(C)`, a microtask | Send. The socket write is in the same tick; the save starts on a later microtask |
| Where the save runs | SQLite utility process | IndexedDB (web) / SQLite (desktop) |
| Transport | HTTP POST, plus your own message echoed on the WebSocket | One socket: SEND, then ACK |
| Waiting | Neither waits | Neither waits |
| Several messages | Each sent separately; order not kept | Up to 8 per chat; `dev_seq` keeps the order |

<details><summary>Evidence</summary>

- `frontend/src/chat/application/engine.ts:478-525`: `queueSend`: outbox, `persistState()`, `changed()`, `pump()`, then `await`
- `frontend/src/chat/application/persistence.ts:77-79, 136-160`: one `writes` chain; snapshot taken when `saveState()` is called
- `research_notes/zalo-pc-db-guide.md` §7: Zalo `STAGE_3`/`STAGE_4`, `addLocalMessage` not awaited, `ne.then(C)`
</details>

## 4. `dev_seq` and `inc`

- **Client:** `pump()` gives a message its number the first time it is sent: `nextDevSeq[conv]`, then +1. The first send in a chat after the engine starts creates a random `inc` and restarts the count at 1. A resend reuses the number from `devSeqs`. The ACK clears the entry; the counter keeps going.
- **Server:** inside the single `Append` transaction it runs dedupe first, then `SELECT MAX(dev_seq) … WHERE user, device, inc, conv`. If `dev_seq ≠ last + 1` it refuses with `out_of_order` and `expect = last + 1`, which the client treats as retryable. A unique index on `(user, device, inc, conv, dev_seq)` backs this up. `dev_seq = 0` means "not checked" (old clients).
- **A new `inc` is made** on the first send in a chat after start, and after a terminal refusal: the failed number can never commit, so the rest of the window is renumbered from 1.
- These counters live in memory only, so every restart or session reopen renumbers whatever is left in the outbox.

```text
send A, B, C → dev_seq 1, 2, 3 (same inc), all on the wire at once
server gets B first → last = 0, 2 ≠ 1 → out_of_order
server gets A       → commits (1)
server gets C       → last = 1, 3 ≠ 2 → out_of_order
client: go-back-N resends [B, C] with the same numbers → 2, 3 commit
```

- **Hole (S1):** say X committed but its ACK was lost before a restart. After the restart X is renumbered to 1 under a new `inc`. The server's dedupe returns X's old ACK **before** the `dev_seq` check, so nothing is recorded under the new `inc`. Y (2) is then refused `out_of_order` forever.

<details><summary>Evidence</summary>

- `frontend/src/chat/application/engine.ts:36-38`: `devSeqs`, `nextDevSeq`, `incs` (memory only)
- `engine.ts:96-102`: `newInc()`
- `engine.ts:127-132`: number given in `pump()`
- `engine.ts:441-462`: retryable → `resendWindow`; terminal → failed, renumber under a new `inc`
- `frontend/src/chat/adapters/server/engine.ts:54`: `retry`, `rate_limited`, `out_of_order` are retryable
- `backend/internal/core/adapters/postgres/messages.go:113-130`: dedupe, then the `last + 1` check
- `backend/migrations/001_init.sql:76-77`: `messages_dev_seq_u`
</details>

## 5. When sending fails

| How it fails | What happens | Saved row |
|---|---|---|
| Socket drops / offline | Stays pending; after catch-up `pumpAll()` resends, same id and `dev_seq` | Kept |
| Retryable refusal (`retry`, `rate_limited`, `out_of_order`) | Whole window resent after a backoff (go-back-N) | Kept |
| Terminal refusal (e.g. `forbidden`) | `state = 'failed'`, saved; rest of the window renumbered | Kept as failed: Retry or Discard |
| Discard | `outbox.delete` + save | Removed (only here) |
| App dies after SEND, before the save | Server has it; SYNC brings it back | None was written; nothing lost |
| App dies after the save | Outbox reloaded and resent; server dedupes | Kept until the ACK |

- A failed send can't tell whether the server committed the message (the ACK may have been lost), so the row is kept and resent with the same id. Dedupe makes that safe either way.
- There is no attempt cap or time limit: `state = 'failed'` is only set on a terminal refusal or a failed upload.

<details><summary>Evidence</summary>

- `frontend/src/chat/application/engine.ts:451-454`: terminal → failed + `persistState()`
- `engine.ts:543`: upload failed
- `engine.ts:547-561`: Retry / Discard accept only failed entries
- Zalo: error 112 after 30 s; startup clean-up `_retryOldMessages`, `limit_sending_time: 864e5` (`research_notes/zalo-timestamps-evidence.md`, startup clean-up note)
</details>

## Opinion (not in the code)

- **Send timeout like Zalo:** after N seconds or attempts, set `state = 'failed'` and keep the row, so the user sees Retry / Discard instead of endless pending.
- **Server time in `HELLO_OK`:** call `clock.observe()` on it, as Zalo learns the server time at login. This narrows R1.
- **Fix S1 first:** on `out_of_order` with `expect` below the window, renumber under a new `inc`, or have the server record `(inc, dev_seq)` on a dedupe hit.

## Not known yet

- Where Zalo's `cliMsgId` comes from, and whether Zalo saves a high-water mark for it. The extracted Zalo JS from 13 Nov is gone.
- None of the holes above has a failing test yet.
