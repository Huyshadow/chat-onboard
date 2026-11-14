# Zalo PC: how history sync from the phone travels (checked 13 Nov 2026)

Static reading of the installed `/Applications/Zalo.app` 26.11.10 (`app.asar` → `pc-dist`). Nothing was run live. It fills the "how the request travels" and "phone offline" gaps in `zalo-local-history-tradeoffs.md` and `zalo-pc-db-guide.md` §8b.

Write-up for humans (Notion, child of the v2 hub): https://app.notion.com/p/417c53c1d44c81a8823ccbff3ba387f8 "Zalo PC: how a message reaches your other devices, and what the server keeps". This file is the raw evidence behind it.

## Summary of the write-up

- Two paths. Live path: PC posts to the server, the server pushes to every logged-in device (own devices too), each device stores its own copy; no device is primary; the phone side is inferred. Repair path: only for holes in history; the phone is the "master device" and is queried as a remote database through the server.
- Zalo's server (inferred): keeps message text only until downloaded, creates the message id and time, has a limited queue per device, keeps delivered/seen marks, groups, friends, and short-lived sync sessions and batch files. No full history unless zCloud.
- Our server (from the Postgres migration): keeps message text, `seq`, time, client id, chats and members with marks, events and outbox, users/devices/logins, for ever. One catch-up rule, no repair path, no primary device.

## What the code shows

- **The PC treats the phone as a "remote database".** Logger names: `remote-database`, `sync-session`, `session-manager`, `sync-channel` (`shared-worker.*.js`). Queries are `GetAll` / `PrepareAll` with `partition, from, to, limit`.
- **The request goes to the Zalo server over the chat WebSocket, not to the phone directly.** Three commands under `SYNC_MESSAGE`: `REQUEST: 590`, `ACK_DELETE_SYNC_SESSION: 591`, `REQUEST_MOBILE_WAKE_UP: 592`. The handler is named `RequestSyncToServerHandler` (`lazy/main-startup.*.js`). Socket timeouts: 10 s for 590, 3 s for 591 and 592; retried up to 3 times with 1 s → 3 s backoff.
- **Request payload** (`requestSync` in `sync-session`): `syncId` (random 32 chars), `syncType`, `ek` and `ik` (public keys of a fresh sync key pair), `toDevice`, `tempKey` (one-time key, only on the first session), `deviceName`, `req: {type, priority, queries, batchSize}`, `ver: 1`, `ussidx`.
- **The phone's status comes back as server events** (`receiveServerEvents`, `OnMobileStatusReceived`). The code calls the phone the "master device". Statuses: `Active`, `WaitingConfirm`, `Confirmed`, `BypassConfirmed`, `Idle`.
- **Batches are files, not socket payloads.** A batch notice carries `syncId, idx, isLast, err, scopes, msgUrl, batchType` (message or metadata). The PC downloads `msgUrl`. Duplicate `idx` is ignored. The session is fulfilled when every `idx` up to the `isLast` one has arrived.
- **The pipeline, read from the error names:** phone encrypts, serializes, compresses, uploads (`MOBILE_ENCRYPT_MSG_FAILED`, `MOBILE_SERIALIZE_FAILED`, `MOBILE_COMPRESS_FAILED`, `MOBILE_UPLOAD_FAILED`); PC downloads, decompresses, deserializes, decrypts (`DOWNLOAD_FAILED`, `PC_DECOMPRESS_FAILED`, `PC_DESERIALIZE_FAILED`, `PC_DECRYPT_MSG_FAILED`).
- **Timeouts** (`session-manager` defaults): `connectTimeout` 10 s (waiting for the user to confirm on the phone → `USER_DONT_CONFIRM`), `batchTimeout` 10 s between batches (`BATCH_TIMEOUT`), `wakeupTimeout` 180 s after a wake-up request (`WAKE_UP_TIMEOUT`), `transferBatchSize` 2000. `Idle` pauses the batch timer when `keepBatchWaitAcrossIdle` is set. Other errors: `MOBILE_BUSY_SYNCING`, `PARTITION_NOT_FOUND`, `CLIENT_NOT_SUPPORT`, `REQUEST_SOCKET_CLOSED`.
- **Cleanup:** the PC saves `{syncId, toDevice}` locally and tells the server to dispose the session when it ends; old sessions are disposed with reason `OutDated` at the next start.

## Not traced

- Which code path decides to call the wake-up, and after which error.
- What happens to a `missing_message_range` row after `WAKE_UP_TIMEOUT` or `USER_DONT_CONFIRM` (kept, retried later, or dropped).
- Where `msgUrl` points and how long the uploaded file lives.
- Anything on the phone or server side.
