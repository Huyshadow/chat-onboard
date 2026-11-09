# Follow one message from typing to disk

Read these paths relative to this directory. A useful first exercise is to search
for `FrameType.Ack`, `FrameType.Deliver`, `queueSend` and `appendPage`.

## 1. Browser: Worker, relay and chat TCP are different connections

```mermaid
flowchart LR
  Page[Browser page: WebChat] -->|postMessage: attach, action, useHere, signOut| Worker[Chat Worker: browser-runtime.ts]
  Worker -->|postMessage: snapshot, delta, status, reply| Page
  Worker -->|IndexedDB: history, outbox, ids| IDB[(Browser IndexedDB)]
  Worker -->|WebSocket bytes at /relay| Relay[Node relay: scripts/web/relay.ts]
  Relay -->|TCP framed bytes| Server[External backend server]
  Desktop[macOS chat worker] -->|TCP framed bytes| Server
  Desktop -->|DAL MessagePort writes| DB[SQLite worker: encrypted chat.db]
  DB -->|DAL MessagePort reads| UI[macOS renderer through preload]
```

Read `src/renderer/web/main.tsx` → `src/renderer/features/chat/adapters/web/worker-api.ts` →
`src/chat/web/chat.worker.ts` → `src/chat/browser-runtime.ts` →
`src/chat/session-wiring.ts` (the wiring desktop `runtime.ts` shares) →
`src/chat/adapters/server/ws-socket.ts` → `scripts/web/relay.ts`.

A browser cannot open the raw TCP socket. The Worker runs the same chat engine as
desktop, and its transport is a WebSocket to the bridge's `/relay`, which copies
bytes to and from the one server named by `DESKFLOW_CHAT_SERVER`. The relay does
not parse frames and the page cannot choose the target. The page keeps a local copy
of the Worker's view (`worker-api.ts`) and answers `snapshot` from it; the Worker
sends one snapshot on attach and deltas after each flush. Opening the page at
`localhost` when the bridge printed `127.0.0.1` (or the reverse) makes the relay's
Origin check reject the socket: open the exact printed URL.

A reply to a `send` action means the Worker queued the send in its durable outbox,
not that the chat server's ACK arrived. The page later sees a delta in which the
message changed from `pending` to `sent`. One tab per identity holds a Web Lock and
the only writer epoch for that identity's database; another tab shows "Chat is open
in another tab" and its "Use here" button takes the lock over. Writes from the old
holder are fenced by the epoch, so a takeover mid-save loses no queued message.

### The temporary `?bridge=node` path

Opening the page with `?bridge=node` uses the previous design instead: the browser
sends HTTP JSON commands and polls snapshots, and the Node bridge owns the TCP
client and the engine.

Read `src/renderer/features/chat/adapters/web/api.ts` → `scripts/web/server.ts` →
`scripts/web/actions.ts` → `scripts/web/session.ts` →
`src/chat/application/web-session.ts` (the temporary-session rules). Its GET snapshots
are ordinary polling responses. There is no SSE, WebSocket or streaming HTTP text-chat
endpoint on this path. An HTTP success for the send action means the bridge queued
the send, not that the ACK arrived. Its sessions live in memory and die with the bridge.

`pnpm web` needs `DESKFLOW_CHAT_SERVER` (for example `localhost:7001`), including when
you only use `?bridge=node`, because the bridge always starts the relay.

Known debt (design decision D3): the browser engine still needs this Node relay for
transport. The follow-up that removes it is a native WebSocket endpoint in the Go
backend, after which the relay and `scripts/web/relay.ts` can be deleted. The owner and
the backend piece are still to be named before piece 4. `?bridge=node` and
`cache-db.ts` go in piece 4 as well (D4), once the browser Worker Playwright suite
is green and `?bridge=node` has not been needed for a release.

## 2. Desktop UI to durable outbox

Read `src/renderer/features/chat/presentation/components/Composer.tsx` and
`src/renderer/features/chat/presentation/hooks/useDraft.ts`, then
`src/preload/preload.ts` → `src/chat/adapters/port/port-server.ts` → `port-ops.ts` →
`runtime.ts` → `application/session.ts` (session commands and lifecycle) →
`application/message-submission.ts` (durable request identity) → `engine.ts`
(protocol adapter) → `application/engine.ts` (messaging rules).

The desktop renderer calls `window.desktop.chat.send`. Preload validates port
responses; the worker validates requests. Main brokers the ports and supervises
processes. It does not forward every message or execute every SQL read. The session
application serializes start, stop and requests from both entry paths. DAL loss
invalidates its generation immediately; shutdown drains writes and applies their
outcomes before runtime acknowledges `stopped`. A failed flush is logged rather
than reported as durable, and old generations cannot publish changed events.

`requestKey` identifies one UI submission across retries. `clientMsgId` identifies
the protocol message across reconnects/resends. These are different identifiers.
The desktop DAL persists the outbox, recent request-key mapping and ID high-water
mark. Read `client-id.ts` and `dal-store.ts` alongside the application engine’s `queueSend`.

`queueSend` waits for state persistence before releasing a newly queued message.
Only one SEND per conversation is in flight. Catch-up runs before outbox resend;
an uploading head holds that conversation's queue. Upload outcomes also hold the
queue until their save succeeds. A failed save restores the uploading state;
the next attachment kick retries recording the cached outcome without another
HTTP upload or a fresh retry budget.

## 3. TCP is a sequence of bytes, not a sequence of JSON objects

Read `src/chat/adapters/server/frame.ts` first, then `client.ts` and `protocol.ts`.

```text
[4-byte unsigned big-endian length][1-byte frame type][UTF-8 JSON bytes]
length = 1 + number of JSON bytes
```

SEND has type 5, ACK 6, DELIVER 7, READ 8, SYNC 9 and SYNC_RESULT 10.
`encodeFrame` creates that byte buffer; the client writes it to a TCP socket.
TCP can split one frame across several reads or combine several frames into one
read. `FrameDecoder.push` buffers incomplete bytes and extracts complete frames.
A JavaScript string's character count is not its UTF-8 byte length.

Try `tests/unit/chat/chat-frame.test.ts` to see fragmentation, coalescing and
invalid lengths. A malformed frame drops the connection because the next frame
boundary can no longer be trusted. `protocol.ts` validates each decoded payload.

## 4. ACK, DELIVER and READ mean different things

Read `src/chat/adapters/server/engine.ts` for validated frame translation, then the corresponding
semantic event cases in `src/chat/application/engine.ts`. Domain values and
application ports live in `src/shared/domain/chat-domain.ts` and
`src/chat/application/chat-engine.ts`; see [the architecture guide](architecture.md).

| Signal | Meaning in this code |
| --- | --- |
| HTTP send response | Browser bridge queued the command |
| SEND | Client asks the server to accept a chat message |
| ACK | Server accepted a SEND and assigned sequence/server ID/time |
| DELIVER | Server sends a message to a connected client |
| SYNC_RESULT | Server returns history after a conversation cursor |
| READ | Client reports its read position to the server |

An ACK removes the matching outbox entry, stores the sender's accepted message,
persists state and releases the next queued SEND. `sent` is the UI state for
server acceptance. It does **not** prove the recipient has persisted or read it.
DELIVER feeds the receiver's storage path. Replayed sequence numbers are deduped.
A missing sequence can trigger SYNC. SYNC also repairs history after reconnect.
The copied UI does not implement a recipient-delivery/read receipt badge.

The server implementation is external; this copy contains the client behavior
and test fixtures, not the authoritative backend ACK durability implementation.

## 5. SQLite transaction and crash recovery

Read `src/chat/adapters/storage/dal-store.ts` → `src/shared/ipc/dal.ts` → `src/db/runtime.ts` →
`src/db/adapters/sqlite/database.ts`, `schema.ts`, `queries.ts` and
`src/db/adapters/crypto/crypto.ts`.

`persistMessage` queues messages in the DAL adapter. The adapter sends an append
page containing messages and cursor metadata. `database.appendPage` commits both
in one SQLite transaction. That prevents a committed cursor from claiming
messages that never reached disk. If a write fails, the adapter restores its
last persisted cursor so SYNC can recover the missing history.

`saveState` persists conversation metadata, the outbox and IDs. ACK processing
also schedules this save. Do not interpret an engine's temporary in-memory
cursor or an emitted UI event as proof a SQL commit has completed.

The database lives at:

```text
<app userData>/chat/<user>@<device>/chat.db
```

The device ID is saved in settings. To find the actual profile path while the
app is running, inspect `app.getPath('userData')` in Electron main. `chat.db-wal`
and `chat.db-shm` may accompany it. SQLite owns these files; copying only the main
file while the app is running may miss WAL writes.

Message bodies and attachment metadata are AES-256-GCM encrypted. Main uses
macOS safeStorage to unwrap the per-identity key; the DB worker gets the key.
SQLite browsing shows metadata and encrypted body blobs, not plaintext messages.
Read `src/main/adapters/db/key-store.ts` for unavailable/lost key behavior. There is no
plaintext fallback. Reset sets old data aside rather than deleting it.


Current desktop profiles retain SQLite history, queued sends, IDs and drafts when
upgraded from schema v1/v2 to v3. Settings through v5 upgrade to v6 while retaining
identity, server, device and theme. Renderer IndexedDB cache upgrades remain supported.
Old JSON/JSONL history files and IndexedDB-to-SQLite draft imports are no longer
supported; old source files are left untouched, without importing or archiving them.
A profile with an interrupted old import (`ids.migrating`) cannot open or start chat:
it reports a database failure through the existing Try again / Reset chat data UI.
Retry leaves the profile intact. Reset sets the old profile aside and starts fresh;
partially imported history and queued sends are never silently trusted or resumed.

Desktop renderer IndexedDB caches help display/search history. They are separate
from the SQLite worker and do not replace its durable transactions. The browser
`?bridge=node` bridge's Map-based storage is also separate and deliberately temporary. The browser Worker has its own durable store in IndexedDB (`indexeddb-store.ts`).

## 6. HTTP byte transfers for attachments

Read these in order:

1. `src/chat/adapters/media/read-chunks.ts` and `chunks.ts`: read/hash file bytes.
2. `uploader.ts`: create upload, check stored bitmap, send missing chunks, complete.
3. `media-api.ts`: HTTP POST metadata, PUT `application/octet-stream` chunk bodies,
   hash header, bounded response reads and HTTP Range downloads.
4. `src/main/adapters/media/media-cache.ts` and `media-protocol.ts`: verify/cache media and
   serve the allowlisted local `media://` resource to Electron.

Each upload chunk is a separate bounded HTTP request. Network response chunks do
not necessarily match application chunk boundaries. Range downloads validate
Content-Range; final media verification compares the full file hash. A successful
media upload is followed by a durable outbox save and then a chat SEND carrying
attachment metadata, which has its own chat ACK. Session retirement cancels
attachment inspection and permanently stops upload scheduling. Native I/O may
finish later, but retired sessions cannot apply those outcomes. Source tokens
remain available until accepted persistence writes drain, then disposal clears
them. The browser demo only shows attachment names.

## 7. Suggested experiments

- Run the frame unit tests and step through `FrameDecoder.push`.
- Sign in as Alice/browser and Bob/macOS. Watch pending become sent, then inspect
  the ACK case and the peer's DELIVER case in the debugger.
- Disconnect/reconnect the backend and follow INBOX/SYNC before resend.
- Run `pnpm test:transport` for real loopback TCP and HTTP tests.
- Read `tests/stress/chat-dal.stress.ts` for refused writes, restart and catch-up.
- Quit/relaunch the desktop and check history/outbox recovery. For a fresh test
  profile, use `pnpm start -- --user-data-dir=/tmp/chat-learning-profile`.

Use the tests' injected transports/schedulers for deterministic stepping. There
is no claim that the current external backend was tested just because a fixture
or an in-memory unit test passed.


## Rejection ownership

Only the currently transmitted conversation head can consume a SEND rejection.
The first rejection consumes its response slot: duplicate retryable errors and
terminal errors arriving during backoff have no effect. A retry timer is consumed
once and cancelled callbacks cannot transmit after reconnect. Conversation-scoped
catch-up errors apply only to active SYNC conversations; a scheduled restart owns
the catch-up round until it runs or is cancelled.

The current server ERROR contract carries only a message reference or conversation
ID. It cannot distinguish a delayed error from an earlier attempt once a newer
attempt of the same message or conversation has started. Full attempt correlation
requires a server-echoed attempt ID (including INBOX/SYNC errors). The local guards
do not claim that stronger guarantee.
