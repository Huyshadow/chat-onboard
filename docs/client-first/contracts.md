# Client-First Contracts (C0)

Status: locked for C1–C4. Issues: #101, #102, #124.

This is the doc every later client-first (CF) ticket and PR links to. It locks decisions, identifiers, event shapes, flags and the reliability policy. It does not repeat the reasoning behind them.

- Spec: [Client-First Migration — Design](../superpowers/specs/2026-11-12-client-first-migration-design.md)
- Design page (the target): [Chat Onboard — Client-First Design: Tables, Flows & Migration](https://app.notion.com/p/415c53c1d44c81e2a2c3dc2dd0222b8a)
- Playbook: [Database Design Principles — Staff Engineering Playbook](https://app.notion.com/p/415c53c1d44c81ffb579e6f8cf392b5d)

The design page is the target and the repo is the baseline. Where they differ, the difference is migration work, not a doc fix.

## 1. Decisions D1–D10

Copied from spec §2. The spec stays the source of truth if the wording ever drifts.

| # | Decision | Source |
|---|---|---|
| D1 | `conv_id` stays an integer: bigint from `conversation_id_seq` on the server, INTEGER / JS Number on clients. No key migration, partitions keep `conv_id % 16`. | Design page, 12 Nov (replaces UUIDv7) |
| D2 | Sequences (`*_seq`) are JS Numbers on the client, exact up to `Number.MAX_SAFE_INTEGER`. | Design page §2 |
| D3 | Electron journal is **fallback-only**: it's written only when the SQLite commit fails or is uncertain. Journal-first is rejected. | #124 |
| D4 | **Client first.** Track C runs now. Track S waits for the DCR batch. | This brainstorm |
| D5 | **No direct Postgres or Redis changes by Claude.** Each server schema change is a DCR that Huy reviews and applies. Claude writes Go only against tables that have already been applied. | Team policy |
| D6 | **Extend the existing chat engine and don't add a second one.** `frontend/src/chat/application/engine.ts` stays the only sync owner. The wire mapping lives in `frontend/src/chat/adapters/server/engine.ts`. | This brainstorm |
| D7 | **The interim cursor stays message-based.** Until `SYNC_EVENTS` is live, sync keeps using `conv_state.cursor` (SQLite) / `convs` (IndexedDB), and `sync_cursors` stays empty. At cutover each chat bootstraps once (rebuild to H, then replay H+1). | Avoids writing message seqs into an event cursor |
| D8 | Media and E2EE are non-goals here. They keep working as they do today (the CLI's E2EE included), and no new tables are designed for them. Bringing E2EE to Electron and Chrome is a separate follow-up project: [GUI E2EE note](https://app.notion.com/p/416c53c1d44c81f79c45d2f2e77900d1). | Design page §9 |
| D9 | A reaction event applies, and the cursor advances, even when its parent message isn't cached. Reactions are keyed by `(conv_id, message_seq, user_id, react_key)`. | Design page §2, §7 |
| D10 | Reactions are commands that carry the desired state (set / unset), never a toggle. | Design page §7 |

## 2. Identifiers

Every `*_seq` is a JS Number (D2). `convId` is an integer / JS Number (D1).

| Name | Minted by | Scope | Uniqueness rule | JS type |
|---|---|---|---|---|
| `requestKey` | The UI (renderer composer / browser page), once per send intent. Today `crypto.randomUUID()` style, validated as `z.uuid()` in `port-protocol.ts`. | One send intent on one device. It is the idempotency key of the page-to-chat call, not a wire field. | Unique per send intent. A retry of the same intent reuses it. Only the last 64 pairs (`RECENT_REQUESTS`) are kept, so it is not a long-term key. | string (UUID) |
| `clientMsgId` | The chat core on this device (`createClientIdClock`, `client-id.ts`). Today the strictly increasing server-aligned millisecond as a decimal string. | One message per `(user, device)`. Sent on the wire as `client_msg_id`. | The server dedupes on `(user, device, client_msg_id)`. Strictly increasing per device, high-water mark persisted before send (`ids.lastClientId`). Never reused. | string |
| `opId` | The client for any outbox command (send, and later reaction set/unset, read). The server echoes it on the event it produces. | One command from one device. | Unique per `(user, device)`. For a send, `opId = clientMsgId` (spec §4.1 migration mapping). Retries reuse it. Server dedupe is `command_dedupe` (DCR-6). | string |
| `serverMsgId` | The server, when the message is accepted (`Messages.Append`). | Global. | Unique. A row with a known `serverMsgId` is never inserted twice. | string (UUID) |
| `messageSeq` | The server, per conversation, at `Messages.Append`. Wire name `seq` today. | One conversation. | Unique and increasing per `convId`. The pair `(convId, messageSeq)` identifies one message. Holes are possible (the engine skips a proven-absent hole). | Number |
| `eventSeq` | The server, per conversation, for every shared event (`sync_events`, today `observation_events` with `conv_event_counter`). | One conversation. | Unique and contiguous per `convId`. The client applies it in order and stops at a gap. Not the same counter as `messageSeq`. | Number |
| `localId` | The client. Primary key of the local `messages` table. | One device's local store. | `'m:<convId>:<messageSeq>'` for an acked row (`ackedLocalId(convId, messageSeq)`), and `= clientMsgId` for a pending one. A pending row keeps its `localId` when its ACK or echo arrives, so the UI keeps one bubble. | string |
| `userEventSeq` | The server, per user, for discovery events (`user_events`, DCR-5). | One user. | Unique and increasing per user. Cursor is `user_sync_cursor`. Server-side only until Track S. | Number |

Notes:

- `localId` is deterministic for acked rows so a migration or a re-projection that runs twice produces the same keys.
- Pending rows are found by `clientMsgId` plus sender, never by `localId` alone (see section 4, projection rules).
- Existing conv_id and seq values on the wire are already numbers, so no conversion is needed (D1, D2).

## 3. ACK and cursor semantics

- **ACK means committed PostgreSQL acceptance.** The server sends `ACK` only after the message (or command) is durably committed. A socket write, a Redis publish or an in-memory enqueue is not an ACK.
- **DELIVERED is never inferred from a socket push.** A pushed `DELIVER` frame only means "the server told this socket". A delivered state exists only from an explicit server receipt.
- **A cursor advances only through a fully applied interval, in the same local transaction as the data.** The cursor must never claim a row that is not on disk. If any part of an interval fails to apply or store, the cursor stays behind the first missing item and the conversation re-syncs from there.
- **Interim cursor (D7).** Until `SYNC_EVENTS` is live the cursor is `conv_state.cursor` (SQLite) and `convs` (IndexedDB), and it counts message seqs. `sync_cursors` stays empty. A `messageSeq` is never written into `sync_cursors.last_event_seq` or `ConvProjection.lastEventSeq` as if it were an `eventSeq`: they are different counters, and `messageSeq` can have holes.
- **Cutover bootstrap** is defined in spec §5: `BOOTSTRAP_START`, capture H, replay through H, then tail after H, applying each page and its cursor atomically. `user_events` discovery (DCR-5) runs before the per-chat bootstrap.

## 4. Event envelope v1

One envelope for every shared event. Producer and consumer code lands in Task 3 (C1, #108): `frontend/src/shared/domain/chat-events.ts` and `frontend/src/chat/application/projection.ts`. Shared domain imports nothing from `chat/`.

### 4.1 Envelope

`EVENT_PAYLOAD_VERSION = 1`.

| Field | Type | Meaning |
|---|---|---|
| `convId` | Number | Conversation (D1) |
| `eventSeq` | Number | Per-conversation event position |
| `eventId` | string | Stable id of the event |
| `type` | string | One of the four types below |
| `actorUserId` | string | Who caused the event |
| `actorDeviceId` | string or null | Which device, if known |
| `opId` | string or null | The command that produced it, if any |
| `payloadVersion` | Number | Payload schema version (1 today) |
| `createdAt` | Number | Server time, ms |
| `payload` | object | Per-type, see below |

### 4.2 Types and payloads

`message_created`: payload `{ messageSeq, serverMsgId, senderUserId, senderDeviceId, clientMsgId, body, createdAt, attachment? }`. `attachment` is `StoredAttachment` from `@shared/domain/chat-domain`.

```json
{ "convId": 1, "eventSeq": 12, "eventId": "e-0012", "type": "message_created",
  "actorUserId": "alice", "actorDeviceId": "dev-a", "opId": "1731400000123",
  "payloadVersion": 1, "createdAt": 1731400000456,
  "payload": { "messageSeq": 9, "serverMsgId": "s-0009", "senderUserId": "alice",
    "senderDeviceId": "dev-a", "clientMsgId": "1731400000123",
    "body": "hello", "createdAt": 1731400000456 } }
```

`reaction_set` and `reaction_unset`: payload `{ messageSeq, userId, reactKey, revision }`.

```json
{ "convId": 1, "eventSeq": 13, "eventId": "e-0013", "type": "reaction_set",
  "actorUserId": "bob", "actorDeviceId": null, "opId": null,
  "payloadVersion": 1, "createdAt": 1731400001000,
  "payload": { "messageSeq": 9, "userId": "bob", "reactKey": "like", "revision": 1 } }
```

```json
{ "convId": 1, "eventSeq": 14, "eventId": "e-0014", "type": "reaction_unset",
  "actorUserId": "bob", "actorDeviceId": null, "opId": null,
  "payloadVersion": 1, "createdAt": 1731400002000,
  "payload": { "messageSeq": 9, "userId": "bob", "reactKey": "like", "revision": 2 } }
```

`read_updated`: payload `{ userId, lastReadSeq }`.

```json
{ "convId": 1, "eventSeq": 15, "eventId": "e-0015", "type": "read_updated",
  "actorUserId": "bob", "actorDeviceId": null, "opId": null,
  "payloadVersion": 1, "createdAt": 1731400003000,
  "payload": { "userId": "bob", "lastReadSeq": 9 } }
```

Local shapes the projection produces:

- `LocalMessage`: `localId, convId, messageSeq (Number or null), serverMsgId (or null), senderUserId, senderDeviceId, clientMsgId, requestKey, body, attachment?, state ('pending' | 'acked'), createdAt`.
- `LocalReaction`: `convId, messageSeq, userId, reactKey, revision`.

### 4.3 Projection rules

`applyEvents(state, events)` is pure: it returns a new state (Maps copied), never mutates its input, and reports `{ applied, stopped? }`. The rules apply per event, in `eventSeq` order (a batch is sorted first):

1. `convId !== state.convId`: stop with `wrong_conv`.
2. `eventSeq <= lastEventSeq`: skip. It is not counted in `applied`.
3. `eventSeq > lastEventSeq + 1`: stop with `gap`. Nothing past the gap is applied.
4. `payloadVersion !== EVENT_PAYLOAD_VERSION`, or a `type` outside the union (checked at runtime, because the wire may send anything): stop with `unsupported`.
5. `message_created`:
   - If a row has the same `serverMsgId`, or the same `(convId, messageSeq)`, change nothing.
   - Otherwise, if a `pending` row has the same `clientMsgId` and `senderUserId`, update that row in place: set `messageSeq`, `serverMsgId`, `state: 'acked'`, the server's `createdAt` and `senderDeviceId`. Keep its `localId` and `requestKey`.
   - Otherwise insert under `ackedLocalId(convId, messageSeq)`.
   - Set `lastMsgSeq = max(lastMsgSeq, messageSeq)`.
6. `reaction_set`: upsert when there is no stored row or `revision >= stored revision`. `reaction_unset`: delete. Neither checks whether the parent message exists (D9). Both are desired state, never a toggle (D10).
7. `read_updated`: `max(existing ?? 0, lastReadSeq)` per user.
8. Every event that is applied or ignored as a no-op sets `lastEventSeq = eventSeq` and counts in `applied`.

C4 (#112) wraps one `applyEvents` result into one local transaction together with its cursor, per section 3.

Interim SYNC (before `SYNC_EVENTS` is live): spec §5 has each SYNC message projected as `message_created`, but exactly how C4 does that, including which `eventSeq` the projection sees, is defined by C4, not here. The gap check in rule 3 is a hard guarantee only on the `SYNC_EVENTS` path, where `eventSeq` is contiguous per conversation.

## 5. Feature flags and compatibility

Flags are read from one env var:

- `DESKFLOW_CLIENT_FIRST`: a comma-separated list. Known values: `outbox-send` (C3) and `event-replay` (C4).
- **All flags are off by default.** An unset or empty variable, and any unknown value, turn nothing on.
- The flag parser itself is Task 2 (C0). The behaviours they gate arrive in C3 (`outbox-send`) and C4 (`event-replay`). Until those PRs land, a flag that is on has no effect.

### 5.1 Compatibility matrix

"Current server" is today's server: it speaks the message-based SYNC and has no `SYNC_EVENTS`. A client never needs a server change for any flag state in Track C.

| Client | Server | `outbox-send` | `event-replay` | Result |
|---|---|---|---|---|
| Old | Current | n/a | n/a | Works as today. |
| New | Current | off | off | Works as today. This is the default. |
| New | Current | on | off | Sends go through the new outbox path (C3). Sync, cursor and wire stay as today. |
| New | Current | off | on | No replay source exists on the current server. The client keeps the message-based interim cursor (D7). The flag is inert until the cutover. |
| New | Current | on | on | As `outbox-send`; the `event-replay` half stays inert for the same reason. |
| New | Cutover server (Track S) | any | off | Interim SYNC is still served. Same as above. |
| New | Cutover server (Track S) | any | on | Each chat bootstraps once, then replays by `eventSeq` (spec §5). |
| Old | Cutover server | n/a | n/a | Server must keep serving the old frames. Track S must preserve that. |

C2's schema change (SQLite v3 to v4, IndexedDB v1 to v2) is forward-only and safe with every flag off: the new tables are created or filled, `conv_state` / `convs` stay as the interim cursor, and the persistence port keeps its shape, so behaviour does not change.

## 6. Reliability policy (#124)

- **The Electron journal is fallback-only (D3).** It is written only when the SQLite commit fails or its outcome is uncertain. Journal-first is rejected. The normal durable path is the single SQLite transaction (pending bubble and outbox row together).
- **Chrome has no journal.** IndexedDB writes go through the single-writer lock and the writer-epoch fence. A failed write means the send is not accepted.
- A send is reported accepted to the user only after something durable holds it (the SQLite commit, or the journal).

### 6.1 Send state machine

```
LOCAL_QUEUED --transmit--> SENT --ACK (PostgreSQL commit)--> SERVER_ACK
      |                      |
      +---- terminal refusal / retries exhausted ----> FAILED
FAILED --user retry--> LOCAL_QUEUED        FAILED --user discard--> (removed)
```

| State | Meaning | Local row | User-facing status |
|---|---|---|---|
| `LOCAL_QUEUED` | Durably stored on this device, not yet written to the socket (offline, behind another send in the same conversation, or waiting for catch-up) | `messages.state = 'pending'` plus a `client_outbox` row | Bubble shown with a "sending" clock. |
| `SENT` | Written to the socket, no ACK yet. A resend after reconnect or a retryable error keeps the same `clientMsgId` | same | Still "sending". The user cannot tell this from `LOCAL_QUEUED`, on purpose. |
| `SERVER_ACK` | The server committed it and answered with `serverMsgId` and `messageSeq` | `messages.state = 'acked'`, outbox row removed | "Sent". The bubble keeps its `localId`. |
| `FAILED` | Terminal refusal (for example `forbidden`), or the device could not store it | outbox row `failed` | "Not sent", with Retry and Discard. |

The ACK or the `message_created` echo of the same `(clientMsgId, sender)` moves a pending row to acked in place (section 4.3, rule 5). There is no `DELIVERED` state in this machine (section 3).

### 6.2 Crash matrix

The id and the outbox row are stored in one transaction, so every row below ends with one bubble and one server message at most.

| Crash point | What is durable | On restart | User sees |
|---|---|---|---|
| Before the SQLite commit | Nothing. The send call never resolved as accepted. | No row, no outbox entry. The page may retry with the same `requestKey`. Because the id and request mapping rolled back together, a new `clientMsgId` is safe. | No bubble. The compose text is still in the draft. No duplicate. |
| After the commit, before SEND | The pending row, the outbox row and the persisted id high-water mark | `load()` restores the outbox. After catch-up the engine resends the head with the same `clientMsgId`. | Bubble with "sending", then "Sent". |
| After SEND, before ACK | Same as above. The server may or may not have committed. | Resend with the same `clientMsgId`. The server dedupes on `(user, device, client_msg_id)` and answers with the original ACK, or the sync echo reconciles the pending row by `(clientMsgId, sender)`. | One bubble, "Sent". Never two. |
| SQLite commit fails, journal written (Electron, D3) | The journal entry only | On the next open the journal is read back into the outbox, then the normal path continues. If the journal cannot be written either, the send is refused at once and the user sees `FAILED`. | "Sending" if the journal holds it, otherwise "Not sent" immediately. |

The journal's file format and replay code are designed in C3 (#115), not here.

## 7. Persistence path map

Today's owners of each path, so each later PR knows what it changes. All paths below are under `frontend/` unless they start with `backend/`. Test names are quoted as they appear in the repo. Note that labels like "(C1)" or "(C3)" inside old test names are older milestone labels, not the CF phases in this doc.

### SEND

| Step | File and symbol |
|---|---|
| Composer, request key | `src/renderer/features/chat/presentation/components/Composer.tsx` (`access.chat.send({ convId, body, requestKey })`), `src/chat/adapters/port/port-protocol.ts` (`send` op, `requestKey: z.uuid()`), `src/chat/adapters/port/port-ops.ts` (`chat:send`) |
| Mint id, dedupe request | `src/chat/application/message-submission.ts` (`createMessageSubmission().submit`, `MessageSubmissionUnavailable`), `src/chat/application/client-id.ts` (`createClientIdClock`) |
| Queue and pump | `src/chat/application/engine.ts` (`queueSend`, `pump`, `transmit`, one in flight per conversation) |
| Durable write | `src/chat/session-wiring.ts` (`saveApplicationState`), `src/chat/application/persistence.ts` (`createPersistenceCoordinator().saveState`), then `ChatPersistence.save` |
| SQLite | `src/db/adapters/sqlite/database.ts` (`saveState`, `writeState`: outbox cleared and rewritten, `ids.lastClientId`, `ids.recentRequests`, `conv_state`, in one `BEGIN IMMEDIATE`) via IPC `dal:saveState` (`src/db/runtime.ts`) |
| IndexedDB | `src/chat/adapters/storage/indexeddb-store.ts` (`save`, `toRows`, `savePage`: `convs`, `outbox`, `meta`) |
| Wire | `src/chat/adapters/server/engine.ts` (`FrameType.Send`) |

Tests: `tests/unit/chat/chat-submission.test.ts` ("deduplicates concurrent requests while the first durable submission is pending", "preserves a minted ID after save failure and confirms it with the same ID on retry"); `tests/unit/chat/chat-engine.test.ts` (`chat engine: sending`, `send stages`, `chat engine: one in flight per conversation (per-key serial queue)`); `tests/unit/chat/chat-client-id.test.ts`; `tests/unit/db/db-database.test.ts` ("saveState replaces the outbox in order and round-trips lastClientId and recentRequests"); `tests/contract/chat-persistence/cases.ts` (C8 save round-trip, C9 save replaces outbox, C10 save caps recent, C16); `tests/e2e/multi-tab-lock.spec.ts` ("case 6: a send straight before a second tab opens makes one bubble, one outbox entry, one delivery").

### ACK

| Step | File and symbol |
|---|---|
| Frame to event | `src/chat/adapters/server/engine.ts` (`eventFromFrame`, `FrameType.Ack` to `accepted`), `src/chat/adapters/server/protocol.ts` (`Ack`) |
| Apply | `src/chat/application/engine.ts` (`handle`, case `'accepted'`: removes the outbox entry, `store()` the message at the ACKed seq, `markOwnRead`, `release`) |
| Durable write | `persistMessage` to `createPersistenceCoordinator().appendMessage` and `drainQueued` (batches of 200, cursor claimed only by the final page, holes tracked in `uncertain`), then `ChatPersistence.append`; plus `persistState` for the outbox removal |
| SQLite | `src/db/adapters/sqlite/database.ts` (`appendPage`, `storeMessage`: `INSERT OR IGNORE` into `messages`, upsert `conv_state`, one transaction) via `dal:appendPage` |
| IndexedDB | `src/chat/adapters/storage/indexeddb-store.ts` (`append`, `appendPage`: `messages.add` with a duplicate `[convId, seq]` as first-write-wins, `convs.put`) |

Tests: `tests/unit/chat/chat-engine.test.ts` ("sends at once when online and stores its own message at the ACKed seq", "an ACK beyond the cursor triggers a SYNC for what it skipped"); `tests/unit/chat/chat-persistence.test.ts` ("does not let a later batch claim a cursor over an earlier failed message"); `tests/unit/chat/chat-persistence-application.test.ts` ("recovers to the durable watermark even when newer inbound state has arrived"); `tests/unit/chat/chat-dal-store.test.ts` (`a batch larger than one page, arriving out of order`); `tests/unit/db/db-database.test.ts` ("a page is all or nothing, and a duplicate seq inside one batch still commits"); contract cases C2 to C6; `tests/stress/chat-dal.stress.ts` ("a cursor never claims a missing row, and a quiet sync leaves everything on disk").

### SYNC

| Step | File and symbol |
|---|---|
| Request | `src/chat/application/engine.ts` (`onConnected` sends `inbox`, `requestSync`, `needsSync`, `restartCatchUp`, `maybeOnline`), `src/chat/adapters/server/engine.ts` (`FrameType.Inbox`, `FrameType.Sync`, `from_seq`) |
| Apply | `src/chat/application/engine.ts` (`handle` cases `'inbox'`, `'history'`, `'message'`; `store()`, `advance()`, hole skipping, `recoverCursor`) |
| Page size | `src/chat/adapters/server/protocol.ts` (`SYNC_PAGE_SIZE = 200`) |
| Persist | same coordinator, `append`, as ACK |
| Server | `backend/internal/core/application/chat/sync.go` (`SyncService.Range` for one page after a seq, authorized by membership; `SyncService.Receipts`) |
| Wiring | `src/chat/session-wiring.ts` (`createSessionResources`, `recover` callback to `recoverCursor`) |

Tests: `tests/unit/chat/chat-engine.test.ts` (`chat engine: connect and catch up`, `chat engine: DELIVER`, `chat engine: memory above a hole`, `chat engine: holes in the server Log (C1)`); `tests/unit/chat/chat-client-recovery.test.ts`; `tests/stress/chat-engine.stress.ts` ("a 50 000-message history with holes every few seqs syncs in bounded pages"); contract cases C3, C6, C7 (out of order, cursor hides the gap, history paging).

### Read

| Step | File and symbol |
|---|---|
| UI to engine | `src/renderer/features/chat/application/conversation.ts` (`markReadIfSeen`), `src/chat/adapters/port/port-ops.ts` (`chat:markRead`), `src/chat/adapters/port/port-protocol.ts` (`markRead` op) |
| Apply | `src/chat/application/engine.ts` (`markRead` moves `readSeq` up to the cursor, never down; `owedReads` holds READs made offline until caught up; `markOwnRead` for own ACK and DELIVER) |
| Persist | `persistState` to `conv_state.read_seq` (SQLite `putConv`) or `convs.readSeq` (IndexedDB `toRows`) |
| Wire | `FrameType.Read` (`up_to_seq`) |
| Other members | `backend/.../chat/sync.go` `SyncService.Receipts` |

Tests: `tests/unit/chat/chat-engine.test.ts` (`chat engine: read`, `chat engine: read receipts made offline (C3)`, "its own messages are read: an ACK and a DELIVER from its other device move readSeq up").

### Reactions

There is no client persistence path today. The frontend has no reaction type, table or store. The only trace is the `TODO(reactions)` comment in `src/chat/browser-runtime.ts` above `conversationDelta`. The server already has reaction code (`backend/internal/core/adapters/postgres/reacts.go`, `message_reactions` in `backend/migrations/001_init.sql`), which DCR-3 reworks.

The reaction acceptance work is test-side only: `tests/unit/reaction/`, `tests/stress/reaction/` (`sync.stress.ts`, `mutants.stress.ts`), `tests/helpers/reaction/`, and the `fixme` placeholders in `tests/e2e/reaction-goals.spec.ts` (see `tests/e2e/reaction-goals.md`). C1 and C4 are where reactions first enter the client, through the projection (section 4) and the new `message_reactions` table from C2.

## 8. Baseline

Taken on `cf/c0-contracts` (based on `docs/client-first-migration-spec`, which sits on `main`), from `frontend/`, with a clean working tree before and after. `pnpm e2e` was not run.

| Command | Result | Counts |
|---|---|---|
| `pnpm typecheck` | pass, exit 0 | five `tsc` projects, no errors |
| `pnpm lint` | pass, exit 0 | `eslint .`, no findings |
| `pnpm test` | pass, exit 0 | 111 test files, 1433 tests passed |
| `pnpm stress` | pass, exit 0 | 4 test files, 148 tests passed, about 9.4 s |

`pnpm stress` prints no throughput lines of its own. The timings below come from a second run with `--reporter=verbose` and are the only throughput-like numbers it produces:

| Stress case | Time |
|---|---|
| `chat-engine.stress.ts`, "a 50 000-message history with holes every few seqs syncs in bounded pages" (asserts under 5 s) | about 150 ms |
| `chat-engine.stress.ts`, per-seed convergence cases | about 50 to 100 ms each |
| `chat-dal.stress.ts`, per-seed cases over the real DAL and database | about 340 to 700 ms each |
| `reaction/sync.stress.ts`, per-seed cases | about 13 to 31 ms each |

These timings are indicative only and machine dependent. The pass/fail counts are the baseline.

Schema versions at baseline (the targets of C2):

| Store | Version | Where |
|---|---|---|
| SQLite | `user_version` 3 (`SCHEMA_VERSION = 3`) | `src/db/adapters/sqlite/schema.ts` |
| IndexedDB | `CHAT_DB_VERSION = 1` | `src/chat/adapters/storage/indexeddb-schema.ts` |

## 9. Rollback

- Turn the flags off: unset `DESKFLOW_CLIENT_FIRST`, or remove `outbox-send` and `event-replay` from it. Behaviour returns to today's path.
- Schemas never downgrade. SQLite v4 and IndexedDB v2 stay in place, and `conv_state` / `convs` keep serving as the interim cursor (D7), so the old paths keep working on the migrated stores.
- An older build refuses a newer schema (`SchemaError('newer')` for SQLite, a version error for IndexedDB), so a binary rollback after C2 has shipped needs a forward fix, not a downgrade.
- Server rollback is per DCR and lives in each DCR document (spec §6). Claude does not run DDL (D5).

## 10. Open questions

Tracked in spec §9: [open questions](../superpowers/specs/2026-11-12-client-first-migration-design.md#9-open-questions-the-design-page-still-marks-these-open). Not copied here, so there is one place to update.
