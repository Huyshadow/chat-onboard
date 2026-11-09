# ZL-M4: message recall + delivery/read receipts

> **Code moved.** The `internal/...` paths below name the layout at the time this was written. The packages now live in the unit layout (`core`, `cs`, `client`, `tools`, `domain`, `contract`, `platform`); see [`docs/architecture.md`](../../architecture.md) for the current map.

**Builds on:** ZL-M3 media (`messages.media_id`, `messages.attachment`, `Message.Attachment`).
Code starts only after ZL-M3 is committed: both milestones change `migrations/001_init.sql`,
`internal/proto/messages.go` and `store.Append`, and they share one working tree.

## Rule

A recall is a **message**, not a side channel. A receipt is a **cursor**, not a list of ids.
Both reuse what already exists: recall reuses SEND (dedupe, dev_seq, outbox, fan-out, the client
outbox); receipts reuse the max-merge cursor that READ already uses.

## Recall

### Wire

`SEND` gains two optional fields:

```
SEND {conv_id, client_msg_id, dev_seq, inc, kind: "recall", ref_seq: 42, body: ""}
```

`Message` (DELIVER, SYNC_RESULT) gains:

```
kind      "recall" | omitted (= normal message)
ref_seq   the recalled seq, only on kind "recall"
recalled  true on an original that was recalled; its body is "" and attachment is gone
```

### Decisions

| # | Decision | Why |
|---|---|---|
| 1 | A recall is a SEND with `kind: "recall"` and `ref_seq`. It gets its own seq, dev_seq and outbox row | Dedupe, ordering after the original, durable fan-out and the client's resend-on-reconnect all come for free. A separate RECALL frame would have to rebuild each of them |
| 2 | In the owner's transaction: insert the recall row, then `UPDATE` the original: `body = ''`, `attachment = NULL`, `media_id = NULL`, `recalled_at = now()` | The event tells devices that **already showed** the message. The blanked row means a device that SYNCs **later** never receives the content at all. Both are needed |
| 3 | Clearing `media_id` on the original | ZL-M3 grants `GET /media/<id>` to members of any conversation with a message referencing it. After a recall, that message no longer grants access, so other members lose the download link. The owner keeps it (owner rule) and the bytes stay on disk (ZL-M3 has no GC) |
| 4 | Allowed only if: the original is in the same conversation, `sender_user` is the caller, `kind = 'msg'`, `recalled_at IS NULL`, and `created_at > now() - 24h` (the DB clock, not the core's) | Own messages only, within 24h, only once. Recalling a recall is refused by the `kind` check |
| 5 | Refusal is `ERROR {code: "not_allowed", ref}`, HTTP 409, **final** | The client drops it from its outbox and does not retry. A missing original is the same code, so it doesn't reveal whether seq 42 exists |
| 6 | Order of checks in `store.Append`: dedupe → dev_seq → recall rules → fencing → insert → update original → outbox | Dedupe first, as in ZL-M2: a retry of a recall that already committed is a duplicate ACK, not "already recalled" |
| 7 | The original is locked with `SELECT … FOR UPDATE` before the checks | Two devices of the same user recalling the same message at once: one wins, the other gets `not_allowed` |
| 8 | Unique partial index `(conv_id, ref_seq) WHERE kind = 'recall'` | Database backstop for "only once", like `messages_dev_seq_u` for ordering |
| 9 | Fan-out is unchanged. The recall row is delivered like any message and bumps the inbox | Offline devices learn about it from the inbox pointer and SYNC. Cost: see known limits |
| 10 | Client applies a recall idempotently: blank the local copy of `ref_seq`, show "message recalled" | It may see the event twice (at-least-once), or see the blanked original in SYNC before the event |
| 11 | Recall is offered only for **ACKed** messages | Before the ACK the client doesn't know the seq. Pipelining (dev_seq) guarantees the original commits before the recall anyway, but the reference needs the seq |

### Schema

```sql
ALTER TABLE messages ADD COLUMN IF NOT EXISTS kind        text        NOT NULL DEFAULT 'msg';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS ref_seq     bigint;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS recalled_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS messages_recall_once
    ON messages (conv_id, ref_seq) WHERE kind = 'recall';
```

`msgColumns` / `scanMessage` / `ClaimStale` add `kind, ref_seq, recalled_at` (after ZL-M3's
`attachment`). `Message.Recalled = recalled_at IS NOT NULL`.

## Receipts

### Wire

New frame types, appended (never renumber): `Delivered = 14`, `Receipt = 15`.

```
client → CS   DELIVERED {conv_id, up_to_seq}                       no reply
CS → client   RECEIPT   {conv_id, user, delivered_seq, read_seq}
SYNC_RESULT   + receipts: [{user, delivered_seq, read_seq}]        snapshot, other members only
```

### Decisions

| # | Decision | Why |
|---|---|---|
| 12 | The client sends `DELIVERED` with the highest seq it has **stored**, debounced per conversation (≤ 1 per 500ms) | A cursor, so a burst of 50 DELIVERs costs one frame, and frames arriving out of order are harmless |
| 13 | Cursors are per **user** (not device), max-merged in one Redis hash per conversation: `rcpt:{conv}` with fields `d:<user>` and `r:<user>` | Same CRDT as `read:{user}:{conv}`. One hash per conv makes the SYNC snapshot a single `HGETALL` |
| 14 | `READ` also moves `d:<user>` | Read implies delivered. The existing `read:{user}:{conv}` key stays: it feeds badges and is sharded by user, while `rcpt:{conv}` is sharded by conv |
| 15 | The Lua merge returns the **old** value when the cursor moved (and nothing when it didn't) | The router needs the range `(old, new]` that just became delivered/read |
| 16 | `RECEIPT` goes only to the **distinct senders** of messages in `(old, new]`, excluding the reader: `SELECT DISTINCT sender_user FROM messages WHERE conv_id = $1 AND seq > $2 AND seq <= $3 AND kind = 'msg' AND sender_user <> $4` | Broadcasting every member's cursor to every member is O(n²) frames per round of reads in a big group. Only a sender cares whether *their* message was seen |
| 17 | Delivery uses the existing fan-out path: `Envelope` gains `Receipt *proto.ReceiptMsg` (exclusive with `Msg`); the CS writes RECEIPT when it is set | One PUBLISH per CS node, as for messages |
| 18 | The cursor merge happens before the core answers (so 204 means "stored"); finding the senders and publishing RECEIPT happen after, best-effort: no outbox row, no retry | A missed receipt is repaired by the next one (cursors only grow) or by the SYNC snapshot. Worth less than a message, so it doesn't pay for durability |
| 19 | `SYNC_RESULT.receipts` is filled only on the **final** page of a SYNC (fewer than `SyncPageSize` messages) | The server can't know which page is a client's first, but it knows when a client is caught up. The snapshot is the same for every page; sending it 50 times on a long catch-up is waste |

## Protocol version

`ProtocolVersion` goes from 1 to **2**. The CS today refuses any `v != ProtocolVersion`. Under
ZL-M4 it accepts **1 and 2**, stores the session's `v`, and degrades for v1:

- a recall event goes to a v1 socket as a plain message with body `"(message #42 recalled)"`, and a
  recalled original as body `"(message recalled)"`, so an old client shows something readable
  instead of an empty bubble (DELIVER and SYNC_RESULT both);
- RECEIPT frames are not sent to v1 sockets; `receipts` is omitted from their SYNC_RESULT;
- a v1 client sending `kind: "recall"` is refused with `bad_request`.

DeskFlow keeps working on v1 and opts into recall/receipts by sending `v: 2`.

## Error map additions

| Case | HTTP | ERROR code |
|---|---|---|
| recall: not own / older than 24h / already recalled / not a normal message / unknown seq | 409 | `not_allowed` (final) |
| `kind` unknown, or `ref_seq` missing on a recall, or `kind: "recall"` from a v1 session | 400 | `bad_request` |
| DELIVERED from a non-member | 403 | `forbidden` |

## Tests (one per invariant)

- recall: own message within 24h → original blanked, `recalled: true`, attachment and `media_id` cleared, event row with `ref_seq`.
- recall twice (two concurrent devices) → one commit, one `not_allowed`.
- recall someone else's message / one older than 24h (backdate `created_at`) / a recall row → `not_allowed`.
- retry of a committed recall (same `client_msg_id`) → same ACK, not `not_allowed`.
- after recall, a non-owner member's `GET /media/<id>` → 404; owner's → 200.
- SYNC from 0 after a recall → original blank, event present; the body never appears.
- receipt cursor: DELIVERED 10 then 5 → stays 10; READ 12 moves both `d:` and `r:` to 12.
- receipt targets: carol reads up to a range containing only alice's messages → only alice's devices get RECEIPT; bob gets nothing.
- SYNC: a full page (200) carries no `receipts`; the final page does.
- v1 session: receives the placeholder body for a recall, no RECEIPT.

## Known limits

- A recall bumps the inbox, so it adds **1 to the unread count**. Skipping the bump would leave
  offline devices unaware of the recall until they happen to open the conversation.
- The original's content may survive in Postgres WAL, backups and any client that stored it
  before the event arrived. Recall is a courtesy, not a deletion guarantee (real Chat has the same
  property).
- The receipt sender query scans `(old, new]`; a device returning after a very long absence moves
  its cursor across a large range in one query. A real system bounds it or keeps a per-sender index.
- The SYNC snapshot lists every member. Fine for the seed groups; a 1,000-member community would
  send "seen by N" counts instead.
- Recall is not available for a message the client hasn't had ACKed (decision 11).
