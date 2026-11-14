# Zalo PC: Database Table Design

Source: Notion page https://app.notion.com/p/417c53c1d44c8179aad4d44c7ea1c37c (snapshot 2026-11-13).
Zalo for macOS 26.11.10, static reading. Companion page: `zalo-pc-message-sequence-flows.md`.

## Database design

17 logical databases, declared once in a schema DSL, bound to SQLite (desktop) or IndexedDB (web).
Desktop: SQLite files in WAL mode; per-user files encrypted with SQLCipher. No foreign keys: tables are
linked by id columns (`convId`, `userId`, `msgId`) and joined in code.

Files under `~/Library/Application Support/ZaloData/Database/_production/`:

| Path | Holds | On disk |
| --- | --- | --- |
| `<userId>/Core/Index.db` | Non-partitioned Core tables (likely) | Encrypted |
| `<userId>/Core/Message/<convId>.db` | `message` table, one file per conversation (`g<id>.db` = group, `stranger_box.db`) | Encrypted |
| `<userId>/{MsgInfo,Media,Reaction,Res,Sync,Meta,Preferences,E2ee}.db` | Per-user side DBs | Encrypted |
| `Storage.db`, `Qos.db`, `Trust.db`, `SecureLocalstorage.db`, `Migrate/Subjects.db` | Shared across accounts | Plain |
| `Encrypt/DBState.db` | Encryption migration state | Plain |
| `ftsm_<userId>.db` | FTS5 message search, outside the DSL | Encrypted |

| DB | Scope | Main tables | Corruption |
| --- | --- | --- | --- |
| Core | Per user | message, conversation, friend, group, preview_message, unread_conv, E2EE, media, cloud (44 tables) | FULL |
| MsgInfo | Per user | ConvMsgStatus, unreadInfo, MsgUrgency, TTLItem | FULL |
| Sync | Per user | missing_message_range | PARTIAL |
| Media | Per user | image, file, link, utils_media | FULL |
| Reaction | Per user | reaction, unread_react, effect_res, live_emoji | FULL |
| Res | Per user | res, ref, SyncDownload, meta | FULL |
| E2ee | Per user | e2ee_metadata, e2ee_registration, device_list | FULL |
| Meta | Per user | partition_key | PARTIAL |
| Preferences | Per user | ai_translation_settings, ai_translation_consent, reminder_extra | PARTIAL |
| Profile | Per user | alias (no file) | PARTIAL |
| Search | Per user | idx_queue, stcont, stidx, stkw (unused) | PARTIAL |
| Trust | Shared | trust_identity, link_history, enclave_root, enclave_keyring | PARTIAL |
| Storage | Shared | info-cache, cocos-res, db-stchecksum | PARTIAL |
| SecureLocalstorage | Shared | async-store | PARTIAL |
| Qos | Shared | qoslogv2, actionlog | PARTIAL |
| ZLog | Shared | metas, modules, pages (no file) | PARTIAL |
| DBState | Shared | data_transform | FULL |

Corruption column (corrected 14 Nov 2026): only `SQLITE_CORRUPT` / `SQLITE_NOTADB` count. PARTIAL = that file alone is deleted, recreated empty and the query retried once, silently; a chat's `Core/Message/<convId>.db` is PARTIAL by its table setting although Core is FULL. FULL = every FULL database is deleted together, input is blocked and the app relaunches, then history comes back from the phone. See `zalo-db-broken-at-startup.md`.

## How the messaging tables relate

Conversation id is the spine: 1:1 id = other person's user id, group id = `g` + group id. All links are logical.

- Core.conversation.userId = Core.message.toUid (one file per conversation)
- Core.conversation -> Core.preview_message, Core.unread_conv, MsgInfo.ConvMsgStatus (userId = convId), Sync.missing_message_range (by convId)
- Core.message.msgId -> Media image/file/link, Reaction.reaction (rMsgId), Core.notifications, MsgInfo.TTLItem

## Messaging core tables

### Core.message — 74 columns, PK msgId, partitioned by toUid
Traced columns: `msgId` (server id; pending sends use a local id then delete+reinsert), `cliMsgId` (client id; with fromUid = dedup key),
`toUid` (conversation id, partition key), `msgType`, `sendDttm` (leads paging indexes), `message` (json body, extra field-level encryption),
`src` (LOCAL / SOCKET / MISS_MSG / SYNC_MOBILE_DB), `status` (MSG_LOCAL / MSG_SENT / MSG_FAIL, updated by 502/522),
`mentions`, `quote`, `serverTime`, `fromUid` ("0" = me), `dName`, `ttl`, `cmd` (socket cmd, -1 local), `e2eeStatus`,
`isLocalMsgId`, `localPath`, `folderPath`, `syncFromMobile`, `isErrorInfo`, `hasReact`, `sendErrorCode`, `resend`, `cancelled`.
Indexes: PK msgId · UQ (toUid, sendDttm, msgId) · IX (toUid, msgType, sendDttm) · IX (msgType, sendDttm).

### Core.conversation — 17 columns, PK userId
`userId` (conversation id), `localType`, `outside`, `isGroup`, `firstSmsLocalId`, `respondedByMe`, `numMsg` (running count, not verified),
`infoCheckSearch` ({lastMessageTime, lastType}), `syncFromMobile`, `lastSmsLocalId`, `preLastSmsLocalId`, `pinned`, `label`.
Never written in the same transaction as messages.

### Core.preview_message — 18 columns, PK convId
Last-message snapshot for the conversation list. IX messageTime. computedMessage / computedIcon precomputed.

### Core.unread_conv — 9 columns, PK convId
smsUnreadCount, mentionUnreadCount, strangerUnreadCount, lastProcessMsgId (IX), lastProcessMsgTime.

### Core.notifications — 5 columns, PK ts
Mentions of me: type, uid, ts, toUid, msgId.

### MsgInfo.ConvMsgStatus — 2 columns, PK userId
Watermark per conversation: `data = {uid: {seen, deliver, lastCheck}}`. Written on 502 / 522.

### MsgInfo.unreadInfo — 3 columns, PK userId
Unread divider: mId, userId, timestamp. Flushed every 10 minutes.

### MsgInfo.TTLItem — 11 columns, PK (msgId, ttlType)
Disappearing messages. UQ (expireOn, toUid, msgId, ttlType) drives cleanup.

### Sync.missing_message_range — 6 columns, PK id
id = convId_fromTs, convId, fromTs, toTs (moves down after each batch), reason, status (0 / 1 / 3).
IX (convId, toTs), IX (status, toTs).

### Media.image — 15 columns, PK msgId
Image index per conversation; file and link share the design. Core has copies; remote flag
`change_media_db.should_use_new_media_db_flow` picks which DB is written.

### Reaction.reaction — 12 columns, PK rMsgId
Aggregated reactions, one row per reacted message.

### Meta.partition_key — 4 columns, PK (database, table, key)
Registry of partition values for partitioned tables such as message.

## Connection settings and encryption

PRAGMA key (encrypted DBs), journal_mode WAL, journal_size_limit 512 MB, wal_autocheckpoint 500,
synchronous NORMAL, locking_mode NORMAL, cache_spill OFF, busy_timeout 5000.
One pool per DB; sweep every 10 s closes oldest idle (>15 s) when more than 45 are open.
Desktop = whole-file SQLCipher + field transform on `message`. Plain -> encrypted via `sqlcipher_export`, tracked in DBState.

## Who writes each database

| Table | Written by |
| --- | --- |
| Core.message | Send (temp row, swap to server id, or MSG_FAIL row), receive (insertMulti replace), phone sync (insertMulti no replace), status pushes (UPDATE status) |
| Core.conversation | Conversation manager on every new message |
| Core.friend, group | Friend list / profile refresh; group events |
| Core.e2ee_* | e2ee_session + e2ee_deciphered in one transaction on decrypt |
| MsgInfo | ConvMsgStatus from receipts; unreadInfo, MsgUrgency, TTLItem. MsgInfo, Quotes, ThreadMsg, ThreadHis have no writer |
| Media / Core media | Receive and phone sync, picked by remote flag |
| Reaction, Res | Reaction manager cache flush; resource cache on receive and sync |
| Sync | Gap-sync range manager |
| Trust | trust_identity + link_history in one transaction on QR device linking |
| ftsm_<userId> | Shared-worker search task manager |

75 other tables are documented on sub-pages (Contacts/Groups, Conversation features, Media/Cloud, E2EE store,
MsgInfo extras, Media and Res, Reaction and E2ee, Trust, Preferences, Infrastructure).
