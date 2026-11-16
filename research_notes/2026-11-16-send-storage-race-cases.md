# Send, storage and read/write races: every case (checked 16 Nov 2026)

Branch: `feat/zalo-react-picker` (main up to #195). Code reading only: nothing was run, no test was written yet.

## Short version

- `clientMsgId` is **not a UUID**. It is the server's millisecond, strictly increasing per device (Chat PC / Zalo style). The UUID is the composer's `requestKey`, a renderer-side "same click" key.
- **2 real risks (🔴):** an id can be reused after a crash (the new message silently vanishes), and a full disk makes receive re-fetch the same page forever.
- **3 smaller gaps (🟡):** a duplicate bubble on reconnect, a stale thread when a save fails, and a failed text save widening the crash window.
- Everything else (save ordering, ACK before save, read receipts, multi-tab, UI re-reads) is handled (🟢).

## How it works, in plain words

1. The composer makes a UUID `requestKey` and asks the chat worker to send.
2. The worker mints `clientMsgId = max(now + serverOffset, last + 1)` and maps `requestKey → clientMsgId` (`ids.recent`).
3. A text message is **saved and sent at the same time** (Zalo parallel send). An attachment waits for its save.
4. The server dedupes on `(user, device, client_msg_id)` forever (unique index). The same id in the same conversation returns the **original** ACK. In another conversation it returns `ErrIDReused`.
5. All local writes (message appends and state saves) run one after another on a single queue. The UI re-reads the DB only after that queue has flushed.

## Cases

| # | Area | Case | Verdict |
|---|------|------|---------|
| R1 | Server ↔ storage | Id reused after a crash or a failed save | 🔴 Risk |
| R2 | Server ↔ storage | Own message arrives by SYNC before its ACK: shown twice | 🟡 Likely |
| R3 | Server ↔ storage | ACK arrives before the save finishes | 🟢 Handled |
| R4 | Server ↔ storage | Crash after SEND, before the save | 🟢 By design |
| R5 | Server ↔ storage | Outbox row still on disk after its ACK (a later save failed) | 🟢 Safe |
| R6 | Read ↔ write | Append and save racing each other on disk | 🟢 Handled |
| R7 | Read ↔ write | Read cursor (`readSeq`) going backwards / reads made offline | 🟢 Handled |
| R8 | Read ↔ write | UI reading the DB while the worker writes | 🟢 Handled |
| R9 | Read ↔ write | A save fails: the UI is never told to reload | 🟡 Gap |
| R10 | Read ↔ write | Two tabs writing the same store | 🟢 Handled |
| R11 | Full storage | Send with attachment, no room | 🟢 Handled |
| R12 | Full storage | Send text, no room | 🟡 Gap (feeds R1) |
| R13 | Full storage | Receive, no room: endless re-sync | 🔴 Risk |
| R14 | Full storage | Renderer cache full | 🟢 Not an issue |

### R1. Id reused after a crash 🔴

- **What we thought:** the persisted high-water mark (`ids.last`) makes ids unique across restarts.
- **What the code does:** a text SEND leaves before its save is on disk. If the app crashes in that gap, or the save fails (`notSaved`), `ids.last` on disk is behind what was sent. On restart, the server clock offset starts at 0 again, and the restore step only looks at the outbox and `ids.recent`, not at my stored messages.
- **Why it matters:** if the device clock is behind the server, the next id after restart can equal one already sent. The server returns the old message's ACK, so the new message disappears with no error. If it lands in another conversation, it fails with `ErrIDReused`. The chance is low, but the loss is silent.
- **Fix ideas:** also restore from the largest `clientMsgId` of my own stored messages, or persist the server offset next to `ids.last`.

<details><summary>Evidence</summary>

- `frontend/src/chat/application/client-id.ts:20-31`: mint and `offset = 0` on start
- `frontend/src/chat/application/engine.ts:489-491`: `persistState()` then `pump()` (send) without waiting
- `frontend/src/chat/application/engine.ts:513-518`: failed text save → `notSaved`, still sent
- `frontend/src/chat/session-wiring.ts:137-138`: restore = max(last, outbox keys, recent values)
- `backend/internal/core/adapters/postgres/messages.go:230-243`: dedupe returns original / `ErrIDReused`
</details>

### R2. Duplicate bubble on reconnect 🟡

- **What the code does:** if the ACK is lost and the socket reconnects, the SYNC page brings my own message back, but server history rows carry no `client_msg_id` (only the ACK has it). The page cannot match it to the pending outbox row, so both show until the resend gets its (deduped) ACK.
- **Zalo:** matches incoming copies by `sender + client id` and keeps one.
- **Fix ideas:** have the server include `client_msg_id` on history/pushed rows for the sender, and match on it.
- **Not confirmed by a test yet.**

<details><summary>Evidence</summary>

- `frontend/src/chat/adapters/server/protocol.ts:25`: `client_msg_id` only on `Ack`
- `frontend/src/renderer/features/chat/application/conversation.ts:72-75`: `dropShown` matches by `clientMsgId`
- `frontend/src/chat/application/engine.ts:76-83, 418-422`: on the late ACK, `store()` skips (seq already stored), outbox row removed
- `research_notes/zalo-reliability.md:11, 110`: Zalo `checkDuplicate` on `uidFrom_cliMsgId`
</details>

### R3. ACK before the save 🟢

The first save (with the outbox row) and the ACK's save (without it) run in order on one queue, so the last write wins and is correct. `queueSend` already expects the row may be gone. Evidence: `persistence.ts:77-79`, `engine.ts:522`.

### R4. Crash after SEND, before the save 🟢

The server has the message; the next start's SYNC brings it back (as a normal history row). Only the local copy was lost. Evidence: `engine.ts:114-119` comment.

### R5. Outbox row left on disk after the ACK 🟢

On restart it is resent with the same id; the server's permanent unique index returns the original ACK and the row is removed. Safe because dedupe never expires.

### R6. Append vs save on disk 🟢

One `writes` chain. The cursor is held behind any failed append ("hole") until a replay fills it; old work is dropped by `generation`. Evidence: `persistence.ts:64-123, 153`.

### R7. Read cursor 🟢

`readSeq` only moves forward (`Math.max`). Reads made offline are kept in `owedReads` and sent after catch-up. Evidence: `engine.ts:329-330, 194, 590-599`.

### R8. UI reads vs worker writes 🟢

`changed` is posted only after `store.flush()`; the page drops answers from older fetches by `generation`. Evidence: `session-wiring.ts:169-178`, `conversation.ts` `fetchLatest`.

### R9. Save failed → no reload 🟡

`flush()` returns false when a save failed or a hole is unresolved, and then `changed` is never posted. The thread stays stale until a later save succeeds. Evidence: `persistence.ts:175-182`, `session-wiring.ts:171-176`.

### R10. Two tabs 🟢

IndexedDB store bumps `meta.writerEpoch` on open and aborts writes from an older holder. Evidence: `indexeddb-store.ts:29`.

### R11. Attachment, storage full 🟢

The row is taken back out, the request key is freed, `StorageFull` is thrown so the user can try again. Evidence: `engine.ts:496-505`, `message-submission.ts:56`.

### R12. Text, storage full 🟡

Still sent, kept in memory as `notSaved` until a later save works or the ACK arrives. Fine for the message, but `ids.last` is not on disk meanwhile, so it widens R1.

### R13. Receive, storage full: endless re-sync 🔴

- **What the code does:** an append that fails (quota) calls `recover`, which resets the cursor and calls `requestSync` straight away. The page comes back, fails to save again, and asks again. No backoff, no stop on quota. The status also flips syncing ↔ online each round.
- **Fix ideas:** back off (reuse `backoffDelay`), and on `quota` stop and show a "storage full" state instead of retrying.

<details><summary>Evidence</summary>

- `frontend/src/chat/application/persistence.ts:111-115`: failed batch → `deps.recover(...)`
- `frontend/src/chat/application/engine.ts:470-476`: `recoverCursor` → `requestSync` immediately
- `frontend/src/chat/adapters/storage/indexeddb-store.ts:36, 273`: quota detected as `'quota'`, but append still reports plain `ok: false`
</details>

### R14. Renderer cache 🟢

`cache-db.ts` keeps at most 200 messages per conversation and is not the source of truth.

## Not known yet

- R2 and R13 need a test to confirm (R2: drop an ACK and reconnect; R13: fake a quota error on append).
- Whether Zalo handles the crash case in R1 (restart with clock behind server).
