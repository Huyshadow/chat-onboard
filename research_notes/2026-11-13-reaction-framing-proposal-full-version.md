Here is the result of "fetch" for the Page with URL https://app.notion.com/p/417c53c1d44c819685b2f17794803d71 as of 2026-11-13T08:19:01.242Z:
<page url="https://app.notion.com/p/417c53c1d44c819685b2f17794803d71" icon="🧩">
<ancestor-path>
<parent-page url="https://app.notion.com/p/417c53c1d44c81118bb3df6bfa1dda21" title="Chat Board — DB & Flow (v2, Zalo PC-based)"/>
<ancestor-2-page url="https://app.notion.com/p/407c53c1d44c81c69734ea00fc64eefe" title="Reaction Chat — 6-Week MVP Requirements (v1.1 — Concise)"/>
<ancestor-3-page url="https://app.notion.com/p/407c53c1d44c8062b9d9fb24efec9b8f" title="Reaction Chat: Requirement"/>
</ancestor-path>
<properties>
{"title":"Proposal: our message flow and Reaction Framing design (draft for review, 13 Nov 2026)"}
</properties>
<iconMetadata>{"type":"emoji","emoji":"🧩"}</iconMetadata>
<content>
<callout icon="📝" color="yellow_bg">
<b>Draft for review. Nothing new here is built or applied yet.</b> This page is our own design for chat-onboard: client database, server database, send flow, receive flow and Reaction Framing. Each part says what we <b>follow</b> from Zalo PC and what we <b>learned</b> from its weak spots and do differently. Sources: the Zalo PC pages in this hub and a read of the current repo (server migration, client SQLite schema, wire frame list, reaction test harness). Tables marked <b>new</b> are proposals. Postgres changes are for the maintainer to review and apply.
</callout>

<table-of-contents />

## The short version

<b>Main idea:</b> we copy Zalo PC's shape (the app reads from a local database, draws a sent message right away, catches up from a cursor after reconnecting) and fix the places where Zalo can lose messages, put them in the wrong order, or show duplicates.

- <b>Client database:</b> 5 tables exist. For 19 Nov add 3 columns (<code>frame_id</code>, <code>frame_rev</code>, <code>event_cursor</code>) and 1 table (<code>reacts</code>). New <code>conversations</code> table so the chat list shows names offline. Same changes go into IndexedDB (web).
- <b>Server database (maintainer applies):</b> new <code>message_frames</code> table, 2 new event kinds (<code>frame_selected</code>, <code>frame_removed</code>), plus dedupe and usage indexes.
- <b>Sending:</b> draw, save and send at once, several in flight per chat. Each message carries <code>dev_seq</code>; the server won't store N before N-1, so everyone sees the same order. Server supports it, web client doesn't yet.
- <b>Receiving:</b> save the message and move the cursor in one transaction, then send "delivered". A gap triggers SYNC. A failed save doesn't move the cursor, so nothing is lost.
- <b>Vs Zalo:</b> reliability is better (but the web client never sends "delivered"); time is right (order comes from the server's <code>seq</code>); concurrency is weakest (one send at a time per chat; parallel send fixes it).
- <b>Reactions (shared frame):</b> one frame per message with a revision. A click shows at once; fast taps merge (max 1 request per 600 ms per message). A conflict rolls back to the server's frame. Received frames never autoplay.
- <b>KR check:</b> KR2, KR3, KR4 covered. KR1 (fps) not yet: "noise scenario" undefined. KR5 (one data layer) partly.
- <b>Open questions:</b> shared frame or per-user reactions (shared recommended)? Spam limit per message or per user? What is the "noise scenario"? Who can replace or remove a frame (proposed: any member)? Are the offline chat list and parallel send in 19 Nov or later?

## Changes after review (13 Nov 2026)

| What changed | Before | Now |
| --- | --- | --- |
| Client table list | The diagram showed 5 boxes and looked like the whole design | The client has 5 tables today (<code>messages</code>, <code>conv_state</code>, <code>outbox</code>, <code>drafts</code>, <code>ids</code>), all built before this proposal. 19 Nov adds <code>reacts</code> and three columns |
| Client <code>outbox</code> | Listed as coming from Zalo | Our own choice. Zalo keeps a pending send as a <code>MSG_LOCAL</code> row in its message table |
| Zalo on reload | "Zalo loses in-flight sends on reload" | Wrong. The row stays in the file, stuck as "sending", because nothing sweeps it at startup |
| <code>frame_ops</code> table | New table for pending frame clicks | Dropped for 19 Nov. Pending clicks live in memory. At the offline milestone they become <code>outbox</code> rows with a <code>kind</code>, as the harness spec says |
| Offline chat list | Not mentioned | Decided: add a client <code>conversations</code> table (see Part 1). It stores the directory's answer, so the chat list shows names offline |
| Server diagram | No <code>auth_sessions</code>; outbox keyed <code>(conv_id, seq)</code>; 10 tables not mentioned | Auth added; outbox key fixed to <code>(conv_id, event_seq)</code>; out-of-scope tables listed |
| Send flow (Part 3) | Save the outbox row, wait, then send. One message in flight per chat | Save and send at the same time. Many in flight per chat, kept in order by <code>dev_seq</code>. This is what makes Zalo feel fast |
| ACK commit | Said "one transaction" | Checked in code: two transactions in a fixed order (message + cursor, then outbox). Safe, because a resend after a crash is deduped |
| Delivered receipt | Said "sent after the commit" | Still the plan, but the web client does not send DELIVERED at all today |
| Save queue (Part 4) | "Per conversation" | Wrong. The client has one write queue for all chats, like Zalo. Acceptable: one SQLite file allows one writer at a time |
| Reliability, time, concurrency | Not covered | New section after Part 4 compares Zalo and our demo on each |
| Schema changes | Listed for SQLite only | The same changes apply to the IndexedDB adapter (web). See Part 1 |
| KR coverage | Not checked | New "KR check" section: 3 KRs covered, 2 need additions, listed there |

## What we follow and what we learned, at a glance

| Topic | Zalo PC does | We follow | We learned, so we change |
| --- | --- | --- | --- |
| Where the UI reads | Local database only | Yes | Nothing |
| Pending send | Temp row in the message table; draw, save and send run together | Yes: draw, save and send together | The row lives in <code>outbox</code>, not in <code>messages</code>. No ghost "sending" row |
| Message identity | Client id + server id | Yes, <code>client_msg_id</code>  • <code>seq</code> | The server enforces the client id as unique, so every retry is safe |
| Success | Delete temp row, insert server row | Same idea: local row becomes the server row | One transaction, not three separate writes |
| Order | Many sends in flight; order rebuilt from timestamps, a retry can be overtaken | Many sends in flight | Each send carries <code>dev_seq</code>; the server refuses N until N-1 is stored, then gives one <code>seq</code> per conversation |
| Duplicates on receive | In-memory key, smaller id wins | Dedupe by id | Primary key <code>(conv_id, seq)</code> in the database, survives a restart |
| Delivered receipt | Sent before the message is saved | Watermark per member, forward only | Sent after the local commit |
| Cursor | In <code>localStorage</code>, moves even after a failed write | A cursor that drives catch-up | Stored in SQLite in the same transaction as the messages |
| Missing history | Pulled from the phone | No | Pulled from the server after the cursor |
| Storage layout | 17 databases, one message file per conversation, no foreign keys | Plain tables linked by id | One SQLite file. Per-conversation files only pay off at Zalo's scale |
| Reactions | Added counts, flushed on a timer, never rolled back | One record per reacted message, kept apart from the body | State + revision, saved with the cursor, rolled back on conflict |

## Part 1. Client database (local SQLite)

One file per account and device. Five tables exist today: <code>messages</code>, <code>conv_state</code>, <code>outbox</code>, <code>drafts</code> and <code>ids</code>. All of them were built before this proposal. For 19 Nov, one table (<code>reacts</code>) and three columns are new. Pending frame clicks are kept in memory, not in a table.

```mermaid
erDiagram
  conv_state ||--o{ messages : "conv_id"
  conv_state ||--o{ outbox : "conv_id"
  conv_state ||--o| drafts : "conv_id"
  conversations ||--|| conv_state : "conv_id"
  reacts ||--o{ messages : "frame_id"
  messages {
    integer conv_id PK
    integer seq PK "server order"
    text server_msg_id
    text client_msg_id
    text sender
    blob body_enc
    real ts
    text media_id
    text frame_id "NEW current frame"
    integer frame_rev "NEW 0 means no frame"
  }
  conv_state {
    integer conv_id PK
    integer cursor "last message stored without a gap"
    integer last_seq
    integer read_seq
    integer event_cursor "NEW last event applied without a gap"
  }
  outbox {
    text client_msg_id PK
    integer conv_id
    blob body_enc
    text state
    integer position "send order"
  }
  drafts {
    integer conv_id PK
    blob text_enc "unsent text"
  }
  conversations {
    integer conv_id PK "NEW table"
    text kind "direct or group"
    blob title_enc "group title, null for direct"
    text peer_user "other person in a direct chat"
    blob peer_name_enc
    integer member_count
    real updated_at "last directory refresh"
  }
  ids {
    text k PK
    text v "last client id, recent requests"
  }
  reacts {
    text react_id PK "NEW table"
    text react_key
    text renderer
    text static_path
    text animation_path
    text sha256
  }
```

| Our table | Status | What it holds | Zalo PC table it comes from | Follow | Learned |
| --- | --- | --- | --- | --- | --- |
| <code>messages</code> | Exists | One row per stored message, keyed by conversation and server sequence | <code>Core.message</code> | Keep both the client id and the server id on the row | The key is the server sequence, and pending sends are not in this table. So a send never needs delete + insert |
| <code>outbox</code> | Exists | Messages waiting to be sent or acknowledged | None. Zalo has no outbox: the pending send is a <code>MSG_LOCAL</code> row inside <code>Core.message</code>, with a <code>resend</code> column | Save the pending send to disk so it can be shown and resent after a reload | <b>Our own choice.</b> <code>messages</code> is keyed by the server <code>seq</code>, which a pending send does not have yet, so it waits in its own table and success never changes a row's key. In Zalo the row survives a reload but stays stuck as "sending" |
| <code>conv_state</code> | Exists, 1 new column | Per conversation: message cursor, last and read sequence, and the new event cursor | <code>Core.conversation</code>, <code>Core.unread_conv</code>, <code>preview_message</code>, and the cursor Zalo keeps in <code>localStorage</code> | One small row per conversation with high-water marks | The cursor is in the same transaction as the messages. Much smaller than Zalo's tables: with one file the chat list JOINs the last message (no preview copy), unread is <code>last_seq - read_seq</code>, and watermarks live on the server |
| <code>messages.frame_id</code>, <code>frame_rev</code> | New columns | The confirmed frame of a message and its revision | <code>Reaction.reaction</code> (one row per reacted message, <code>currentIcon</code>) and <code>Core.message.hasReact</code> | One reaction record per message | A state with a revision instead of added counts in JSON. Saved at once, not on a 5-minute timer |
| Pending frame clicks | In memory for 19 Nov, no table | Clicks not yet confirmed by the server. The UI draws them on top of the confirmed frame | Zalo's in-memory reaction send queue | Same as Zalo: draw at once, keep in memory | A click is lost on reload. At the offline milestone they move to disk as <code>outbox</code> rows with a <code>kind</code> |
| <code>reacts</code> | New table | Local copy of the frame catalogue and file paths | <code>Reaction.effect_res</code>, <code>Res.res</code> | Cache assets locally so hover never needs the network | Each asset has a hash, and a missing file falls back to the static image |
| <code>drafts</code>, <code>ids</code> | Exist | Unsent text per conversation; small key-value store | <code>Core</code> draft and id helpers | Yes | Nothing |
| <code>conversations</code> | <b>New table</b> | One row per conversation: kind, title, the other person in a direct chat, member count | <code>Core.conversation</code>, <code>Core.group</code>, <code>Core.friend</code> | Keep the chat list on the device so it draws with no network | One row with only what the directory returns. Pin, label and stranger box stay out until the product needs them. Kept apart from <code>conv_state</code> because it is written by a different source (directory vs messages) |

<b>How the chat list works offline.</b> Opening the app draws the list from <code>conversations</code> JOIN <code>conv_state</code> JOIN the last message, with no network. In the background the app asks the directory for titles and writes them in one transaction. If the directory cannot be reached, the stored rows stay and nothing is shown as an error. A message for a conversation the table does not know yet (a new group while offline) shows as "Conversation N" until the next refresh. Titles and names are encrypted like message bodies.

Not copied from Zalo, on purpose: <code>Sync.missing_message_range</code> (the server is our archive, the cursor is enough), <code>MsgInfo.ConvMsgStatus</code> on the client (the server keeps the watermarks), <code>Reaction.unread_react</code> (out of the MVP).

```sql
ALTER TABLE messages   ADD COLUMN frame_id TEXT;
ALTER TABLE messages   ADD COLUMN frame_rev INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conv_state ADD COLUMN event_cursor INTEGER NOT NULL DEFAULT 0;
CREATE TABLE conversations (conv_id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('direct', 'group')),
  title_enc BLOB, peer_user TEXT, peer_name_enc BLOB, member_count INTEGER NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE reacts (react_id TEXT PRIMARY KEY, react_key TEXT NOT NULL, renderer TEXT NOT NULL,
  static_path TEXT NOT NULL, animation_path TEXT, sha256 TEXT NOT NULL);
```

<b>The same changes on the web (IndexedDB).</b> KR5 asks for one data layer for SQLite (PC) and IndexedDB (web). Both adapters implement the same port (<code>ChatPersistence</code>) and pass one conformance suite, so every change above also goes into the IndexedDB adapter's next version: <code>frame_id</code> and <code>frame_rev</code> on the message record, <code>event_cursor</code> on the conversation-state record, and new <code>reacts</code> and <code>conversations</code> stores. Saving a frame and moving <code>event_cursor</code> must be one IndexedDB transaction, as it is one SQLite transaction.

<toggle heading="h4">
Evidence

- Current client schema: <code>frontend/src/db/adapters/sqlite/schema.ts</code>, <code>SCHEMA_VERSION = 3</code>. Tables: <code>messages</code>, <code>conv_state</code>, <code>outbox</code>, <code>ids</code> (v1), <code>drafts</code> (v2).
- Titles today come only from the network: <code>chatConversationTitles</code> in <code>frontend/src/shared/ipc/channels/chat.ts</code> line 161 returns <code>{convId, kind, title, peer, memberCount}</code> from the account service (<code>/conversations</code>, <code>backend/cmd/chat/authsvc.go</code> line 64), and fails with <code>E_CHAT_UNAVAILABLE</code> offline. <code>INBOX</code> items carry only <code>conv_id, last_seq, read_seq, unread</code> (<code>proto/messages.go</code> line 182).
- Chat list preview by JOIN: <code>frontend/src/db/adapters/sqlite/queries.ts</code> line 55, <code>FROM conv_state c LEFT JOIN messages m ON m.conv_id = c.conv_id AND m.seq = c.cursor</code>.
- Zalo pending send and no startup sweep: <mention url="https://app.notion.com/p/417c53c1d44c8174a98ac20ad331823c">Zalo PC send flow: what the code actually does (checked 13 Nov 2026)</mention>, section 5.
- Harness wants frame ops as outbox rows with a kind, and 5 unsent ops that survive <code>reload()</code>: <code>frontend/docs/superpowers/specs/2026-11-05-reaction-kr1-harness-design.md</code> lines 72, 99, 105. <code>messages</code> has <code>PRIMARY KEY (conv_id, seq)</code>; <code>outbox</code> has <code>client_msg_id TEXT PRIMARY KEY</code> and <code>body_enc BLOB NOT NULL</code>; <code>conv_state</code> has <code>cursor, last_seq, read_seq</code>.
- Send stages in the engine: <code>frontend/src/chat/application/chat-engine.ts</code>, <code>SendStage = 'saved' | 'transmit' | 'acked' | 'retry' | 'failed'</code>. "saved" comes before "transmit".
- Zalo tables: <mention url="https://app.notion.com/p/417c53c1d44c8179aad4d44c7ea1c37c">Zalo PC: Database Table Design</mention>, sections <code>Core.message</code>, <code>Core.conversation</code>, <code>Reaction.reaction</code>.
</toggle>

## Part 2. Server database (Postgres)

Zalo's server could not be read, only its client. So this part follows Zalo's ideas (client id, watermarks, one reaction record per message) and is otherwise our own design. The migration has 20 tables, all built before this proposal in earlier learning milestones. The diagram shows the 11 that matter for login, messages and reactions. Everything in it exists today except <code>message_frames</code> and two event kinds. The other tables are listed below as out of scope.

```mermaid
erDiagram
  users ||--o{ devices : "user_id"
  devices ||--o{ auth_sessions : "user_id, device_id"
  users ||--o{ conv_members : "user_id"
  conversations ||--o{ conv_members : "conv_id"
  conversations ||--|| conv_event_counter : "conv_id"
  conversations ||--o{ messages : "conv_id"
  observation_events ||--o| outbox : "conv_id, event_seq"
  messages ||--o{ observation_events : "conv_id, message_seq"
  messages ||--o| message_frames : "conv_id, message_seq"
  reacts ||--o{ message_frames : "react_id"
  reacts ||--o{ observation_events : "react_id"
  messages {
    bigint conv_id PK
    bigint seq PK "order inside the conversation"
    uuid server_msg_id
    text sender_user
    text sender_device
    text client_msg_id "unique per user and device"
    text body
    text kind "msg or recall"
    bigint reaction_revision "used as frame revision"
    timestamptz created_at
  }
  conversations {
    bigint conv_id PK
    text kind "direct or group"
    text title
  }
  conv_members {
    bigint conv_id PK
    text user_id PK
    text role
    timestamptz left_at
    bigint delivered_seq "watermark"
    bigint read_seq "watermark"
  }
  conv_event_counter {
    bigint conv_id PK
    bigint next_event_seq
  }
  observation_events {
    bigint conv_id PK
    bigint event_seq PK
    text kind
    bigint message_seq
    text actor_user
    text actor_device
    text client_event_id "the op_id"
    text react_key
    uuid react_id
    bigint reaction_revision
    boolean is_noop
  }
  message_frames {
    bigint conv_id PK "NEW table"
    bigint message_seq PK
    uuid react_id
    text react_key
    text updated_by
    timestamptz updated_at
  }
  reacts {
    uuid react_id PK
    text react_key
    int asset_version
    text renderer
    text static_path
    text animation_path
    text content_sha256
    text status "published or retired"
  }
  outbox {
    bigint conv_id PK
    bigint event_seq PK "one row per event still to push"
    bigint seq "the message the event is about"
    int attempts
    timestamptz next_try
    timestamptz locked_until "sweeper lease"
    uuid lock_token
  }
  auth_sessions {
    uuid session_id PK
    text user_id
    text device_id
    text refresh_token_hash "hash only, never the token"
    text previous_token_hash "rotation grace window"
    timestamptz expires_at
    timestamptz revoked_at
  }
  users {
    text user_id PK
    text display_name
  }
  devices {
    text user_id PK
    text device_id PK
    text platform
  }
```

| Table | Status | What it holds | Idea from Zalo | Learned |
| --- | --- | --- | --- | --- |
| <code>messages</code> | Exists | Each message once, however many members the conversation has | Client id on every message | Unique index on (user, device, client id), so a retry returns the same row. Zalo's server-side dedupe is unknown |
| <code>conversations</code>, <code>conv_members</code> | Exist | Conversations and who is in them | 1:1 and group share one pipeline | One <code>kind</code> column instead of two sets of endpoints |
| <code>conv_members.delivered_seq</code>, <code>read_seq</code> | Exist | How far each member has received and read | <code>MsgInfo.ConvMsgStatus</code>: a watermark per member, forward only | A watermark over one sequence number is exact. No 20-member cap needed at our size |
| <code>outbox</code> | Exists | Events still to be pushed to members, keyed <code>(conv_id, event_seq)</code> | Server pushes each message to every device | Written in the same transaction as the message. A sweeper with a lease retries it, so a crash after the save cannot lose the push. Keyed by event so a reaction on message 5 does not collide with message 5's own row |
| <code>users</code>, <code>devices</code>, <code>auth_sessions</code> | Exist | Accounts, devices per user, and login sessions | Not readable from Zalo's client | Only the hash of the refresh token is stored; refresh rotates the token and spots reuse; a revoked device stops working |
| <code>conv_event_counter</code>, <code>observation_events</code> | Exist | One ordered log per conversation of everything a client can see happen to a message | Reactions travel on their own channel, apart from messages | They have their own sequence number and can be fetched again. Zalo has no way to fetch past reactions |
| <code>reacts</code> | Exists | The frame catalogue: one row per version of a frame, 6 seeded | Reaction assets are separate resources | Versioned and hashed. A frame changes by a new version, old messages keep pointing at the old one |
| <code>message_frames</code> | <b>New</b> | The current frame of each message, one row per framed message | <code>Reaction.reaction</code>, one row per reacted message | A single current value guarded by a revision, not a list of additions |
| <code>message_reactions</code> | Exists, unused | One row per user and react | Classic per-user reactions | Kept for later if the PO wants per-user reactions |
| <code>partition_epoch</code>, <code>media</code>, <code>media_chunks</code>, <code>media_jobs</code>, <code>e2e_devices</code>, <code>e2e_prekeys</code>, <code>e2e_mail</code>, <code>e2e_convs</code>, <code>audit_log</code> | Exist, out of scope | Partition fencing (16 partitions), file upload and processing, end-to-end encryption, append-only audit log | Earlier learning milestones (M2, M3, M7) | Not part of this design and not touched by it |

<b>Proposed Postgres changes (maintainer applies)</b>

| Change | Detail | Purpose |
| --- | --- | --- |
| New table <code>message_frames</code> | Primary key <code>(conv_id, message_seq)</code>; <code>react_id</code>, <code>react_key</code>, <code>updated_by</code>, <code>updated_at</code> | Current frame per message |
| <code>observation_events.kind</code> | Also allow <code>frame_selected</code> and <code>frame_removed</code>, with the same rules the reaction kinds have | Frame changes go into the existing log |
| Dedupe index | Extend <code>observation_events_dedupe</code> to the two new kinds | A retried <code>op_id</code> can never become a second event |
| Usage index | <code>(actor_user, react_key)</code> where kind is <code>frame_selected</code> and not a no-op | Most-used-frames report counts successful selections only |

<toggle heading="h4">
Evidence

- All server tables: <code>backend/migrations/001_init.sql</code>. <code>messages</code> primary key <code>(conv_id, seq)</code>, unique index <code>messages_dedupe (sender_user, sender_device, client_msg_id)</code>, column <code>reaction_revision</code>.
- <code>conv_members</code> columns <code>role, joined_at, left_at, delivered_seq, read_seq</code> are added by <code>ALTER TABLE</code> in the same file.
- <code>observation_events</code> kinds today: <code>message_created, reaction_added, reaction_removed, reactions_cleared</code>; unique indexes <code>observation_events_dedupe</code>, <code>observation_events_revision</code>; index <code>observation_events_usage</code>.
- <code>reacts</code> is seeded with <code>like, heart, haha, wow, sad, angry</code>.
- <code>auth_sessions</code>: line 289, written by the <code>chat auth</code> service (<code>backend/cmd/chat/authsvc.go</code>); rotation columns added at line 305.
- Outbox re-keyed to <code>(conv_id, event_seq)</code> with <code>locked_until</code> and <code>lock_token</code>: lines 608-641 (ZL-M9).
- No frame table exists: there is no <code>message_frames</code> in the migration.
</toggle>

## Part 3. Send flow

<b>In plain words.</b> You press send. The app makes a client id and the next per-device number (<code>dev_seq</code>) for this chat. Then three things happen at the same time, as in Zalo: the bubble is drawn as "sending", the message is saved in the local outbox, and a SEND frame goes on the socket. You can send again at once; the app does not wait for the first answer.

The server stores message N only if this device's message N-1 in this chat is already stored. If not, it answers <code>out_of_order</code> with the number it expects, stores nothing, and the app resends from there. A stored message gets the next sequence number in the conversation, and the push to the other members is queued in the same transaction. The server answers ACK.

On ACK the app stores the message under its sequence number and moves the cursor, then removes the outbox row. The bubble turns to "sent". A retry reuses the same client id and <code>dev_seq</code>, so the server returns the same sequence number and stores nothing twice.

<b>Example.</b> You type "A", "B", "C" quickly. All three go out without waiting. The server is briefly busy and refuses A. B and C get <code>out_of_order</code> because A is not stored. The app resends A, B, C, and every member sees A, B, C. In Zalo, B and C would be stored first and A would land last.

<b>Why sending before the save is safe.</b> If the tab closes after the send but before the outbox save, the server has the message. The next SYNC brings it back with its client id, so nothing is lost and nothing is doubled.

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant UI as Chat UI
  participant EN as Chat engine
  participant DB as Local SQLite
  participant S as Server
  participant PG as Postgres
  participant B as Other members
  U->>UI: Press send (A, then B at once)
  par At the same time, like Zalo
    UI-->>UI: Draw bubble as sending (text only, no wait for the engine)
  and
    UI->>EN: submit(text)
    EN->>EN: Build the row: client_msg_id (in press order, nothing awaited)
    EN->>EN: Add the row to the end of the memory outbox (a queue per chat), mark it unsaved
    EN->>DB: INSERT outbox (client_msg_id), not awaited
    EN->>EN: pump: give the row dev_seq and inc as it goes out, up to 8 in flight per chat
    EN->>S: SEND A (client_msg_id, dev_seq 1, inc)
    EN->>S: SEND B (client_msg_id, dev_seq 2, inc), no wait for A
  end
  Note over UI,S: An attachment waits for its INSERT before its SEND (its upload resumes from the saved file), and its bubble comes from the saved row
  S->>PG: One transaction per send: check member, dedupe on client id, dev_seq is last + 1, next seq, INSERT messages, INSERT outbox, INSERT message_created event
  PG-->>S: seq, event_seq
  S-->>EN: ACK (client_msg_id, seq)
  S-->>B: DELIVER (conv_id, seq, body) from the server outbox
  EN->>DB: Store message and move cursor, then DELETE outbox row
  EN-->>UI: Bubble becomes sent
  alt A refused for now, B arrives first
    S-->>EN: ERROR out_of_order for B (expect dev_seq 1)
    EN->>S: SEND A again, then B, same ids
  else Server refuses for good
    S-->>EN: ERROR
    EN->>DB: UPDATE outbox state failed
    EN-->>UI: Bubble shows failed, resend button
  else Case 1. Local database dies (outbox save failed)
    DB-->>EN: Save error
    EN->>EN: Keep the row in the memory outbox, mark it unsaved
    EN-->>UI: Bubble stays sending
    S-->>EN: ACK (client_msg_id, seq), the SEND was already out
    EN->>DB: Store message and move cursor
    DB-->>EN: Save error again
    EN->>EN: Cursor stays behind this seq, mark the seq as a hole
    EN->>S: SYNC (conv_id, after cursor)
    S-->>EN: The same message again, from the server copy
    EN->>DB: Store again, cursor moves when the hole is filled
  else Case 2. Network dies
    S--xEN: Socket closed, or no frame for 25 s (ping every 10 s)
    EN->>EN: Drop the socket, clear waiting-for-ACK marks and retry timers
    EN-->>UI: Offline, reconnecting. Bubbles stay sending
    UI->>EN: submit(text) while offline
    EN->>DB: Save in outbox, no SEND yet
    EN->>S: Dial again after a random wait (ceiling 1 s, 2 s, 4 s, up to 16 s)
    S-->>EN: HELLO_OK
    EN->>S: INBOX, then SYNC every chat that is behind
    S-->>EN: Missing messages, now caught up
    EN->>S: SEND every outbox row again, oldest first, same client_msg_id and dev_seq
    S->>S: Duplicate? Yes, store nothing twice
    S-->>EN: ACK with the seq it already has
    EN->>DB: Store message and move cursor, then delete outbox row
    EN-->>UI: Bubble becomes sent
  else Case 3. Both die
    DB-->>EN: Save error
    S--xEN: Socket closed
    EN->>EN: Keep the message in memory only
    EN-->>UI: Bubble says not saved on this device (proposed)
    alt App stays open
      EN->>S: After reconnect and catch-up, SEND again with the same ids
      S-->>EN: ACK (client_msg_id, seq)
      EN-->>UI: Bubble becomes sent
    else App closes first
      U->>UI: Close the app
      EN--xS: Never sent again. Lost, unless the server already stored it
      S-->>EN: If stored, SYNC returns it at the next start
    end
  end
```

<b>Steps 3 to 5 (steps 2 to 4 on the Notion page, which has no Chat UI lane), before anything runs side by side (added 13 Nov, later).</b> These are Zalo's steps 2 to 4 (build the row, schedule the send as a microtask, show the temporary row from <code>cacheMessageLocalSend</code>).

| Zalo step | Ours | Status |
| --- | --- | --- |
| Build the row with a client id and a local message id | <code>client_msg_id</code>, given in press order before anything is awaited. <code>dev_seq</code> and <code>inc</code> are given later, by <code>pump()</code>, as the row goes out. No local message id: the pending send is keyed by client id in the outbox | Built (<code>message-submission.ts</code>, <code>deps.clock.next()</code>; <code>engine.ts</code> <code>pump()</code>) |
| Schedule the send as a microtask | No microtask: <code>queueSend</code> starts the save, then calls <code>pump()</code> in the same call, so the SEND goes out before the save ends | Built (<code>engine.ts</code> <code>queueSend</code>) |
| Show the temporary row, keep it in <code>cacheMessageLocalSend</code> | The UI draws the bubble itself the moment Send is pressed (desktop: <code>LocalSends</code> in the conversation coordinator; browser: the browser chat coordinator), and the saved row replaces it. An attachment's bubble still comes from the saved row | Built (16 Nov). Before, the desktop drew only after the save, the <code>changed</code> event (40 ms in Main, 50 ms in the renderer) and a page read |

The microtask detail comes from the Zalo sequence-flows page. The send verification only confirms that the save and the send do not wait for each other; the microtask itself was not re-checked.

<b>The three ways a send can break (checked against the Zalo build, 13 Nov, later).</b> The diagram above is the proposal. The table says what Zalo PC does, what our demo does today, and what the proposal does.

| Case | Zalo PC 26.11.10 (read in the code) | Our demo today | Proposal |
| --- | --- | --- | --- |
| 1. Local database dies | The temporary row is saved beside the send and its error is only logged. The send goes on. But the message joins the "still sending" list only after a successful save, so it is never resent after a restart | Save comes first. A failed save means no send. The row stays in memory, marked unsaved, and it blocks later messages of that chat until the page submits again | Send goes out anyway. The row stays in memory, and any later save writes it. If the save after the ACK fails too, the seq is a hole and SYNC fetches it from the server |
| 2. Network dies | With shipped defaults the send fails at once and the bubble turns to failed with a resend button. Automatic retry on "no network" only runs when the server turns it on. After a restart, Zalo resends messages that were still sending, with the same client id, if they are under 24 hours old | Rows stay in the outbox on disk. The app redials (1 s doubling to 16 s, random), catches up first (INBOX, SYNC), then resends with the same client id. The server drops the duplicate. Also works after a restart | Same, with many in flight and <code>dev_seq</code> order |
| 3. Both die | The message lives only on screen. Closing the app loses it, because the "still sending" list never recorded it | The send is refused, so nothing is in flight. The text is only in memory | The message is only in memory. It is resent while the app stays open. Closing the app loses it unless the server already has it |

<b>Correction (13 Nov, later).</b> Earlier pages said Zalo has no clean-up at startup for rows stuck as "sending". That is wrong. Two seconds after the chat view starts, Zalo loads its list of sends that were still in flight (kept in <code>localStorage</code>, at most 1000 entries, 24 hours). For each one it looks in the chat's database by client id. If only the "sending" row is there, it sends the message again with the same client id. If a finished row is there too, it deletes the leftover "sending" row.

<b>Correction to this diagram.</b> The old "No ACK in time" branch suggested a timer per message. There is none in our client. A lost ACK is noticed because the socket closes or goes silent for 25 s, and the resend happens after the reconnect.

<b>Today's demo, case 1.</b> It saves first, and a failed save means the message is not sent and the send is refused (<code>engine.ts</code> <code>queueSend</code> returns false, <code>message-submission.ts</code> line 47 throws <code>MessageSubmissionUnavailable</code>).

<toggle heading="h4">
Evidence for the three failure cases

- Zalo, temporary row error is only logged: chat window (<code>Em8I</code>) <code>_showLocalMessage</code>, <code>addLocalMessage(...).catch</code> logs <code>[addLocalMessage] Failed</code>. The "still sending" tracker call <code>onSendMessage(v)</code> is inside the <code>.then</code>, so it only runs after a successful save.
- Zalo, "still sending" list: tracker (<code>FQUQ</code>) keeps conversation, client id and send time in a map, writes it to <code>localStorage</code> key <code>sm_tl</code> 400 ms after a change. Limits in the shipped config (<code>NDmK</code>): <code>limit_sending_msg: 1e3</code>, <code>limit_sending_time: 864e5</code>.
- Zalo, resend at startup: main view (<code>iKSP</code>) calls <code>setTimeout(() => this.chatController._retryOldMessages(), 2e3)</code>. <code>Em8I._retryOldMessages</code> calls <code>getSendingMsgs()</code>, then <code>sendMsgObject</code> with the stored client id, or the E2EE send for encrypted chats.
- Zalo, the database check before resending: <code>FQUQ.doubleCheckDBMsg</code> reads up to 2 rows by <code>cliMsgIdIndex</code>. Status 10 is <code>MSG_LOCAL</code> (module <code>1pet</code>). No row: skip. Only a status-10 row: resend. A finished row plus another row: delete the other row, no resend.
- Zalo, no network: send queue (<code>3AlX</code>) <code>_shouldRetry</code> returns false for <code>ERR_NO_NETWORK</code> unless <code>retry_err_no_network</code> is on; shipped default <code>retry_err_no_network: !1</code> and <code>setting_feature: 0</code>. When on: state DISCONNECT puts the request back in the low-priority line; state CHECKING parks it for up to 50 s (<code>_pushToWaitingForNetworkCheck</code>, <code>5e4</code>).
- Ours, dead socket: <code>frontend/src/chat/adapters/server/client-core.ts</code> lines 50-51 (<code>pingMs</code> 10 s, <code>deadMs</code> 25 s), 198-201 (drop on silence), 218-239 (redial with backoff). Backoff: <code>chat/application/backoff.ts</code> (base 1 s, cap 16 s, full jitter).
- Ours, offline and resend: <code>chat/application/engine.ts</code> <code>onDisconnected</code> lines 187-193, <code>onConnected</code> 176-185, <code>maybeOnline</code> 105-119 (resend only once caught up), <code>pump</code> 74-85. No ACK timer exists in the engine.
- Ours, unsaved row blocks its chat today: <code>engine.ts</code> line 78 (<code>unsaved.has</code> returns), lines 342-348 (a repeated submit saves again).
- Ours, every save writes the whole outbox: <code>chat/application/persistence.ts</code> lines 127-146 (snapshot of the outbox), <code>db/adapters/sqlite/database.ts</code> <code>saveState</code>.
- Ours, failed message save becomes a hole and a SYNC: <code>persistence.ts</code> lines 99-103.
- Not checked: whether Zalo's server turns the no-network retry on, and how Zalo's startup resend behaves when the row has no resend data.
</toggle>

| Step | Zalo PC | Ours | Why |
| --- | --- | --- | --- |
| Local save | Temp row, insert not awaited | <code>outbox</code> row, saved at the same time as the send, not before it | Follow Zalo for speed. Safe for us because the server keeps the message and SYNC returns it if the local save is lost |
| In flight per chat | Many | Many (today's demo: one) | Follow Zalo. Today the demo waits for each ACK before sending the next message in the chat, so fast typing queues behind round trips |
| Transport | HTTP POST out, own echo back on the WebSocket, echo can cancel the request | One socket, SEND then ACK or echo, matched on client id | Learned: Zalo has to solve the same race twice |
| Server dedupe | Unknown | Unique index on client id | Learned: Zalo only retries a timeout if the request never left the machine. We can always retry |
| Order | Two sends to one chat can overtake each other | <code>dev_seq</code> per device and chat; the server refuses a gap with <code>out_of_order</code> | Learned: a retried "A" can land after "B" in Zalo. The server check already exists (ZL-M2) |
| Success | DELETE local row + INSERT server row, separate | Two writes in a fixed order: message + cursor, then outbox delete | A crash between them leaves an outbox row; its resend is deduped and ignored |
| Failure | New <code>MSG_FAIL</code> row with a fresh id | Same outbox row, state failed | Learned: one row per send for its whole life |

<toggle heading="h4">
Evidence for the send flow

- Demo today, one in flight per chat: <code>frontend/src/chat/application/engine.ts</code> lines 24-26 ("One at a time per conv") and <code>pump()</code> line 75 (<code>inFlight.has(convId)</code> returns early).
- Demo today, save before send: <code>queueSend</code> lines 348-359 awaits <code>persistState()</code>, then calls <code>pump()</code>. The bubble is drawn before the wait (<code>deps.changed</code>, line 349).
- ACK saved in two transactions: <code>accepted</code> handler lines 276-283 calls <code>store()</code> (append page) and <code>persistState()</code> (save state); <code>frontend/src/db/adapters/sqlite/database.ts</code> lines 253 and 262 each open their own <code>BEGIN IMMEDIATE</code>.
- Server order check: <code>backend/internal/core/adapters/postgres/messages.go</code> lines 79-131, <code>dev_seq</code> must be last + 1 for (user, device, inc, conv), else <code>OutOfOrderError</code>, checked after dedupe. Wire fields <code>dev_seq</code>, <code>inc</code> and code <code>out_of_order</code> with <code>Expect</code>: <code>backend/internal/contract/proto/messages.go</code> lines 59-73, 199, 223.
- The web client sends neither field: no <code>dev_seq</code> or <code>out_of_order</code> under <code>frontend/src</code>. The Go sim and load clients do (<code>backend/internal/tools/sim</code>, <code>tools/load</code>).
- Zalo sends run side by side and a retry joins the back: <mention url="https://app.notion.com/p/417c53c1d44c81539b05c7aa3188ec9d">Zalo PC reliability: lost, duplicated and out-of-order messages (checked 13 Nov 2026)</mention>, checks 1 and 5.
</toggle>

## Part 4. Receive flow

<b>In plain words.</b> A DELIVER frame arrives. If its sequence number is the next one, the app does one local transaction: insert the message (ignored if already stored) and move the cursor. After the commit it tells the UI and sends DELIVERED to the server, which moves that member's watermark and tells the sender. If there is a gap, or the app has just reconnected, it sends SYNC with its cursor and the server returns the missing messages in order. If the local write fails, the cursor does not move and no receipt is sent, so the message is fetched again later.

```mermaid
sequenceDiagram
  autonumber
  participant A as Sender client
  participant S as Server
  participant PG as Postgres
  participant EN as Chat engine
  participant DB as Local SQLite
  participant UI as Chat UI
  S->>EN: DELIVER (conv_id, seq, body)
  alt seq is the next one
    EN->>DB: One transaction: INSERT messages if absent, move cursor
    DB-->>EN: committed
    EN-->>UI: New message
    EN->>S: DELIVERED (conv_id, up to seq)
    S->>PG: UPDATE conv_members delivered_seq, forward only
    S-->>A: RECEIPT (delivered up to seq)
  else Gap or just reconnected
    EN->>S: SYNC (conv_id, after cursor)
    S-->>EN: SYNC_RESULT, messages in seq order
    EN->>DB: Same transaction per page
  else Local write failed
    EN->>EN: Mark the seq as a hole, cursor stays behind it, no DELIVERED
    EN->>S: SYNC (conv_id, after cursor)
    S-->>EN: The same messages again
    EN->>DB: Store again, cursor moves only when the hole is filled
  end
  UI->>EN: User opens the conversation
  EN->>S: READ (conv_id, up to seq)
  S->>PG: UPDATE conv_members read_seq, forward only
  S-->>A: RECEIPT (read up to seq)
```

| Step | Zalo PC | Ours | Why |
| --- | --- | --- | --- |
| Dedupe | In-memory key sender + client id, lost on restart | Primary key <code>(conv_id, seq)</code> | Follow "drop what you already have". Learned: keep the check in the database |
| Write vs UI | UI event and side writes start before the INSERT finishes | UI is told after the commit | Learned: Zalo can show a message that is gone after a restart |
| Delivered | Sent beside the write, does not wait for it | Sent after the commit (the web client sends none today) | Learned: in Zalo "delivered" does not mean "stored". Waiting costs a few milliseconds |
| Cursor | Moves after 3 failed tries, in <code>localStorage</code> | Moves only with a stored message, same transaction | Learned: Zalo's silent loss after "delivered" |
| Receipts | Per-member watermark, forward only | Same | Follow as is |
| Catch-up | From the phone, by time range | From the server, after the cursor | Our server keeps the history |
| Queue | One line for all conversations | Also one line for all conversations (corrected 13 Nov) | Same as Zalo. New messages still show at once; only the disk writes wait. One SQLite file allows one writer anyway |

<toggle heading="h4">
Evidence

- Wire frames that exist today: <code>backend/internal/contract/proto/frame.go</code>, types <code>SEND, ACK, DELIVER, READ, SYNC, SYNC_RESULT, INBOX, INBOX_RESULT, ERROR, DELIVERED, RECEIPT</code>.
- Zalo send behaviour: <mention url="https://app.notion.com/p/417c53c1d44c8174a98ac20ad331823c">Zalo PC send flow: what the code actually does (checked 13 Nov 2026)</mention>, sections 4 to 6.
- Zalo receive behaviour: <mention url="https://app.notion.com/p/417c53c1d44c8141a036ee247bb569ff">Zalo PC receive flow: what the code actually does (checked 13 Nov 2026)</mention>, sections 5 to 7.
- Checked 13 Nov: the web client sends no DELIVERED frame. It only reads the frame type (<code>frontend/src/chat/adapters/server/protocol.ts</code> line 11).
- Saving incoming messages does not hold up handling: <code>frontend/src/chat/application/persistence.ts</code> line 51.
</toggle>

### When the local database is broken (added 13 Nov 2026)

<b>If the local save fails (built today).</b> Zalo tries the save 3 times, 1 s apart, then drops the batch and moves its cursor past it. We never move the cursor past a failed save. The failed messages are marked as holes and fetched again from the server, as many times as it takes.

<b>If the file cannot be opened (built today, PC app).</b> Chat stops and the screen says the chat database could not be opened. The user gets two buttons: Try again and Reset chat data. Reset moves the old file and its key into a <code>reset-&lt;time&gt;</code> folder (nothing is deleted), makes an empty database, signs in again and fetches every message again from the server, page by page. Unsent messages and drafts are lost, because they exist only in that file.

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant UI as Chat UI
  participant EN as Chat session
  participant DB as Local database
  participant S as Server
  alt At sign-in (built today)
    EN->>DB: Open the file
    DB-->>EN: Open failed
  else While running (proposed)
    EN->>DB: Save or read a message
    DB-->>EN: Error: database disk image is malformed
    EN->>DB: Close the database
    EN->>EN: Stop chat
  end
  EN-->>UI: Show the chat database error screen
  UI-->>U: Buttons: Try again, Reset chat data
  alt Try again
    U->>UI: Try again
    UI->>EN: Retry
    EN->>DB: Open the file again
  else Reset chat data
    U->>UI: Reset chat data
    UI->>EN: Reset
    EN->>DB: Move the old file and key into a reset folder, create an empty database
    EN->>S: Sign in, INBOX, then SYNC each chat from cursor 0
    S-->>EN: All messages, page by page, in seq order
    EN->>DB: Store each page and move the cursor
  end
```

| Point | Zalo PC | Ours today | Note |
| --- | --- | --- | --- |
| How much breaks | A bad chat message file affects one chat; a bad core file (Core index, MsgInfo, Media, Res, Reaction, E2ee, DBState) wipes all of those | One file for all chats, so a bad file stops chat | Zalo's layout limits the damage. Ours is simpler |
| Repair starts | Chat file: by itself, file deleted, recreated, and a <code>db_corruption</code> range refilled from the phone. Core file: the user must confirm a forced restart | The user presses Reset chat data | Ours is manual on purpose: a reset loses unsent messages |
| History comes from | The user's phone, only when it is online | Our server | Ours always works, because the server keeps the history |
| Unsent messages | Not traced | Lost, the screen says so | Known cost |

<b>Proposed: also catch a file that breaks while the app is running.</b>

- <b>The gap today.</b> A damaged file can still open, because only its first page is needed for that. The damage shows later, when a save or a read touches the bad part. Today that looks like any failed save: incoming messages are fetched again and again, sends are refused, and the user is never told why.
- <b>The change.</b> SQLite reports this case with its own error ("database disk image is malformed"). When a save or read fails with it, the app closes the database, stops chat and shows the same screen with Try again and Reset chat data. Any other save error (for example a full disk) keeps today's behaviour: cursor stays, fetch again.
- <b>Why not repair by itself, like Zalo?</b> A reset throws away unsent messages and drafts. The user should choose that, not the app.
- <b>Size.</b> Small: one new message from the database process to the main process, and one new case in the chat session. The screen and the reset already exist. Not planned for 19 Nov.

<b>Web client.</b> It uses IndexedDB, not a file. If the store cannot be opened, the web client tries again and logs the failure. No reset button was found for it. This was a quick read, not a full check.

<toggle heading="h4">
Evidence

- Failed save keeps the cursor and refetches: <code>frontend/src/chat/application/persistence.ts</code> lines 99-103.
- Open failure becomes <code>E_DB_OPEN_FAILED</code>: <code>frontend/src/db/runtime.ts</code> lines 112-123. No integrity check and no corruption handling in <code>frontend/src/db/adapters/sqlite</code>.
- State <code>db_failed</code> and the reset: <code>frontend/src/main/application/chat-session.ts</code> lines 76-81 and 180-192 (<code>reset</code> allowed for <code>key_lost</code> or <code>E_DB_OPEN_FAILED</code>).
- Old files are moved, not deleted: <code>frontend/src/main/adapters/db/key-store.ts</code> <code>setAside</code>, lines 109-123.
- Screen text and buttons: <code>frontend/src/renderer/features/chat/presentation/utils/ui-copy.ts</code> line 33, <code>ChatPanel.tsx</code> line 93.
- Probe, 13 Nov (Node 24 <code>node:sqlite</code>, throwaway file): with pages 2 onward overwritten the file still opens; INSERT and SELECT then fail with <code>ERR_SQLITE_ERROR</code>, <code>errcode 11</code>. A file that is not SQLite at all fails with <code>errcode 26</code>. Our own open also runs the schema and key checks, which were not part of the probe.
- Full history after a reset: <code>frontend/src/chat/application/engine.ts</code> lines 56-63 (<code>sync</code> from the cursor) and 244-247 (asks again while a page is full).
- Web store open failure is retried and logged: <code>frontend/src/chat/runtime.ts</code> line 101, <code>browser-runtime.ts</code> line 360.
- Zalo: 3 tries then discard, and <code>db_corruption</code> ranges filled from the phone: <code>research_notes/zalo-receive-verification.md</code>, <code>zalo-pc-db-guide.md</code> lines 295 and 331.
</toggle>

## Reliability, time and concurrency: Zalo vs our demo (checked 13 Nov 2026)

<callout icon="🔎" color="gray_bg">
Compares the three Zalo pages on these topics with the current chat-onboard code (<code>origin/main</code> at <code>b207d90</code>), read statically. "Our demo" means what the code does today. "Proposed" means a change on this page.
</callout>

### The short version

- <b>Reliability: already better than Zalo, one gap.</b> We never drop a received batch, never move the cursor past a failed save, and fill gaps from the server. The gap: the web client sends no "delivered" receipt at all.
- <b>Time: already right.</b> Order comes from the server's <code>seq</code>; time is only the label. The Zalo case where two members see a different order cannot happen here.
- <b>Concurrency: the one area to work on.</b> Sending is one message at a time per chat (Part 3 proposes many in flight with <code>dev_seq</code>). Saving incoming messages uses one queue for all chats, like Zalo, which is fine for one SQLite file.

### Reliability

<b>Verdict: Better than Zalo, except the delivered receipt.</b>

| Guarantee | Zalo PC | Our demo |
| --- | --- | --- |
| A sent message reaches the server | <b>Mostly.</b> A timeout after the request left is never retried, the user must resend | <b>Yes.</b> Every retry reuses the same client id and the server drops copies, so any retry is safe. The outbox is sent again after a reload |
| A received message is saved | <b>Not always.</b> After 3 failed saves the batch is dropped and the cursor moves on | <b>Yes.</b> A failed save keeps the cursor behind the hole and fetches again from the server |
| No duplicates after a restart | <b>Weak.</b> The duplicate check lives in memory | <b>Yes.</b> Database key <code>(conv_id, seq)</code> on the client, unique client id on the server |
| Missing history comes back | <b>Sometimes.</b> From the phone, for a fixed list of reasons | <b>Yes.</b> SYNC from the server after the cursor |
| No "sending" bubble stuck forever | <b>No.</b> No startup sweep | <b>Yes.</b> The outbox is loaded and sent again on start |
| Unread and chat list match the messages | <b>Usually.</b> Written separately | <b>Yes.</b> Unread is <code>last_seq - read_seq</code>; the preview is a JOIN on the last message |
| "Delivered" tick means saved | <b>No.</b> Sent beside the save | <b>Not sent at all</b> by the web client. Proposed: send after the local commit |

<b>Why it matters:</b> Zalo's server forgets messages, so Zalo has to choose "never get stuck" over "never lose". Ours keeps history, so a client can always fetch again and does not have to drop anything.

### Time

<b>Verdict: Already right. Order does not depend on any clock.</b>

| Topic | Zalo PC | Our demo |
| --- | --- | --- |
| What decides order | Timestamps, plus a "+1 ms" fix on each device | The server's <code>seq</code>. Time is only the label |
| Clock correction | Once at login, server time in whole seconds; error about ±1 s | Every ACK and incoming message brings the server's time in milliseconds; error about the one-way network delay (tens of ms) |
| Time on your own message | Your local send time, kept if the server's is within 2 min | Local time while sending, then the server's commit time. The label can change by a minute at most; the position never moves |
| Timezone | The viewer's own | The viewer's own |
| Regional servers | Can't tell from the code | Out of scope for the MVP |

<b>Example.</b> Tom in San Francisco has a clock that reads 0.7 s slow. Huy in Hanoi sends B, then Tom sends A. In Zalo, Tom sees A above B and Huy sees B above A. In our demo the server gives B seq 41 and A seq 42, and both screens show B, A.

<b>Small gap (opinion, low priority):</b> our clock correction does not subtract the network trip. It only affects the client id and the "sending" label, never order, so it can wait.

### Concurrency

<b>Verdict: Sending is slower than Zalo; everything else is on par or better.</b>

| Where | Zalo PC | Our demo | Proposed |
| --- | --- | --- | --- |
| Send, one chat | Many in flight, order can break | One in flight; the next waits for the ACK | Many in flight, ordered by <code>dev_seq</code> (Part 3) |
| Send, save vs network | Together | Save first, then send | Together (Part 3) |
| Saving incoming messages | One save queue for all chats | Also one write queue for all chats. Messages show at once; only disk writes wait | Keep. One SQLite file allows one writer at a time, and each batch holds just one chat's new messages |
| Catch-up after reconnect | From the phone, per gap | One SYNC per chat, all chats at once | Keep |
| Server | Can't tell | Chats run side by side; one lock per chat keeps <code>seq</code> in order | Keep |
| Several tabs | Not applicable | One tab owns the session ("Use here") | Keep |

<b>Why it matters:</b> the send path is the only place a user waits on us: fast typing in one chat queues behind round trips. Fixing it also prepares the path reaction clicks will use.

<toggle heading="h4">
Evidence

- Failed save keeps the cursor and refetches: <code>frontend/src/chat/application/persistence.ts</code> lines 99-103 (<code>uncertain</code> holes, <code>deps.recover(convId, durable cursor)</code>).
- One write queue: <code>persistence.ts</code> line 56 <code>let writes: Promise&lt;void&gt;</code>, line 66 <code>writes = writes.then(work)</code>, shared by all conversations.
- Inbound handling not held up by saves: <code>persistence.ts</code> line 51.
- Retry with same id and backoff: <code>frontend/src/chat/application/engine.ts</code> lines 303-317. Resend after catch-up: <code>maybeOnline()</code> line 118.
- Order by seq: <code>frontend/src/db/adapters/sqlite/queries.ts</code> line 115 <code>ORDER BY seq DESC</code>; outbox by <code>position</code>, line 144.
- Clock: <code>frontend/src/chat/application/client-id.ts</code>, <code>observe(serverTs)</code> sets <code>offset = serverTs - now()</code>, no round-trip correction; called from <code>engine.ts</code> lines 254 and 267.
- Time label in the viewer's timezone: <code>frontend/src/renderer/features/chat/presentation/components/MessageRow.tsx</code> line 44, <code>toLocaleTimeString</code>.
- No DELIVERED sent: <code>frontend/src/chat/adapters/server/protocol.ts</code> line 11 only reads the frame type.
- Zalo side: <mention url="https://app.notion.com/p/417c53c1d44c81539b05c7aa3188ec9d">Zalo PC reliability: lost, duplicated and out-of-order messages (checked 13 Nov 2026)</mention>, <mention url="https://app.notion.com/p/417c53c1d44c81f1b67ac8adf8b0926e">Zalo PC message time and server routing: what the code does (checked 13 Nov 2026)</mention>.
</toggle>

### Still unknown

- How long our client takes per write under load, i.e. whether the one write queue ever delays a busy chat noticeably. Settle with the e2e load run and a timing log around <code>persistence.append</code>.
- Send-to-ACK p50/p95 before and after the parallel send. Settle with the existing <code>stage</code> hooks (<code>saved</code>, <code>transmit</code>, <code>acked</code>).

## Part 5. Reaction Framing

### Decision needed first

The repo holds two reaction models. They cannot both be the 19 Nov prototype.

|  | Shared frame (recommended) | Per-user reactions |
| --- | --- | --- |
| What a message has | One frame, chosen by whoever clicked last | Many reactions, one per user and react |
| Where it lives today | Client test harness and its pass/fail oracle | Server table <code>message_reactions</code> |
| Fits the requirement wording | Yes: "a selected reaction frame", "frame conflicts", "who can replace or remove it" | Closer to classic emoji reactions |
| Cost to pick it | One new server table, two new event kinds | Rewrite the harness contract, reference client and mutants |

<b>Recommendation (opinion):</b> shared frame. The server has no reaction write path yet, so nothing is thrown away. The event log, catalogue and sync path are the same for both models.

### What we follow and learned from Zalo's reactions

| Topic | Zalo PC | We follow | We learned, so we change |
| --- | --- | --- | --- |
| Click | Drawn at once, kept in memory, sent in the background | Yes, for 19 Nov | At the offline milestone the click is saved to disk first, as an <code>outbox</code> row |
| Target | The message's client id | Target by message | We use <code>(conv_id, message_seq)</code>, which every device already has |
| Storage | One row per reacted message, apart from the body | Yes | A state with a revision, not counts that are added |
| Burst of taps | Batched every 300 ms, the 11th item is dropped | Batch taps | Latest tap replaces the unsent one. Nothing is dropped silently |
| Failed send | One retry, cache never reverted | No | Retry with the same <code>op_id</code>. A reject rolls back to the server's frame |
| Saving | localStorage every 60 s, SQLite every 5 min | No | Same transaction as the event cursor |
| Duplicates | Counts drift upward for ever | No | An event with an older or equal revision is ignored |
| Catch-up | No endpoint returns past reactions | No | Event sync after the cursor, and history pages carry the frame |
| Reaction before its message | Parked, can wait for ever | No | Cursor moves, the frame arrives with the message |

### How it works, in plain words

<b>Hover.</b> The frame animation plays on your device only, from cached files. Nothing is sent.

<b>Click.</b> The app keeps a pending operation in memory and shows the new frame at once, marked as pending. It sends "set frame X on message 42, I last saw revision 3". More taps replace the unsent operation, so 20 taps become one or two requests.

<b>Server.</b> One transaction runs the checks in the table below. If they pass, it saves the frame, raises the revision to 4, takes the next event number and writes the event. If the revision does not match, someone else changed the frame first and the server answers with the current frame.

<b>Sender.</b> On ACK, one transaction saves the confirmed frame and revision, deletes the pending operation and moves the event cursor. On a conflict it saves the server's frame and drops its own.

<b>Receiver.</b> If the event's revision is not newer, ignore it. Otherwise save the frame and the event cursor together and show the frame without playing the animation.

<b>Reconnect.</b> Ask for all events after the event cursor. This is what catches a frame change on an old message, which a message cursor alone would miss.

```mermaid
sequenceDiagram
  autonumber
  actor U as User A
  participant A as Client A
  participant DA as Local SQLite A
  participant S as Server
  participant PG as Postgres
  participant B as Client B
  participant DBB as Local SQLite B
  U->>A: Hover a frame
  A-->>U: Play animation locally, nothing sent
  U->>A: Click frame X on message 42
  A->>A: Keep pending op in memory (op_id, frame X, base_rev 3)
  A-->>U: Show frame X as pending
  A->>S: FRAME_SELECT (op_id, conv, message 42, frame X, base_revision 3)
  S->>PG: One transaction: lock message row, run the checks
  alt All checks pass
    PG-->>S: message_frames = X, revision 4, event_seq 118
    S-->>A: ACK (op_id, revision 4, event_seq 118)
    A->>DA: One transaction: messages.frame_id and frame_rev, move event_cursor
  A->>A: Drop the pending op
    A-->>U: Frame X confirmed
    S-->>B: EVENT frame_selected (message 42, frame X, revision 4, event_seq 118)
    B->>DBB: One transaction: set frame and revision, move event_cursor
    B-->>B: Show frame X static, no autoplay
  else Revision is stale
    S-->>A: REJECT CONFLICT (current frame Y, revision 4)
    A->>DA: One transaction: set frame Y and revision 4
  A->>A: Drop the pending op
    A-->>U: Roll back to frame Y
  end
  Note over A,S: After a reconnect: sync events after event_cursor, then resend pending ops with the same op_id
```

### The checks, in order

| # | Where | Check | If it fails |
| --- | --- | --- | --- |
| 1 | Client | Is there already an unsent op for this message? | Replace it with the new tap. Latest tap wins |
| 2 | Client | Is an op in flight for this message, or was one sent less than 600 ms ago? | Wait. Send on the trailing edge |
| 3 | Client | Did the local save of the op succeed? (from the offline milestone; ops are in memory for 19 Nov) | Send nothing. Show the frame as failed |
| 4 | Server | Was this <code>op_id</code> already committed by this user and device? | Return the earlier result. Same id with different content → <code>ID_REUSE</code> |
| 5 | Server | Is the user an active member of the conversation? | <code>FORBIDDEN</code> |
| 6 | Server | Does the message exist and is it not recalled? | <code>UNKNOWN_MESSAGE</code> |
| 7 | Server | Is the frame a published one in <code>reacts</code>? | <code>UNKNOWN_FRAME</code> |
| 8 | Server | Does <code>base_revision</code> equal the stored revision? | <code>CONFLICT</code> with the current frame and revision |
| 9 | Server | Is it the same frame the message already has? | Record a no-op event: takes an event number, changes no revision, no usage count |
| 10 | Receiver | Is the event's revision newer than the stored one? | Ignore (duplicate or out of order) |
| 11 | Receiver | Is the event the next one after the event cursor? | Sync events after the cursor instead |
| 12 | Receiver | Is the message in the local cache? | Move the cursor anyway. The frame arrives with the history page |
| 13 | Receiver | Is the animation file cached and its hash correct? | Show the static image, fetch in the background |
| 14 | Receiver | Did the local save succeed? | Cursor stays. The event is fetched again |

### How we prove it

The client harness already tests these rules against a fake server. It only needs the real client to plug in.

| Test | Pass when |
| --- | --- |
| Lost ACK | Same <code>op_id</code> resent; the server holds one event and one usage count |
| Stale revision | The UI ends on the server's frame and revision |
| Duplicate and out-of-order events | Every device ends on the server's frame; no revision ever goes down |
| Offline catch-up (after 19 Nov) | 50 peer changes while offline plus 5 local unsent clicks: all converge after reconnect, the clicks survive a reload. Needs the clicks on disk |
| Spam | 20 taps per second for 10 s: at most 2 requests in any 1 s, the last tap ends confirmed |
| No autoplay | 0 animation plays for frames received live, caught up, or loaded from history |
| Latency | Click to receiver display, p95 at most 1,000 ms over 200 reactions |

<toggle heading="h4">
Evidence

- Wire types and reject codes: <code>frontend/tests/helpers/reaction/contract.ts</code>, <code>FrameSelectOp</code>, <code>FrameRemoveOp</code>, <code>AckFrame</code>, <code>RejectFrame</code> (<code>CONFLICT, ID_REUSE, FORBIDDEN, UNKNOWN_MESSAGE, UNKNOWN_FRAME</code>), <code>ServerEvent</code>.
- Thresholds: <code>KR1</code> in the same file: <code>frameOpThrottleMs 600</code>, <code>spamMaxReqPerSec 2</code>, <code>convergenceP95Ms 1000</code>, <code>offlinePeerChanges 50</code>, <code>offlineLocalOps 5</code>.
- Test design: <code>frontend/docs/superpowers/specs/2026-11-05-reaction-kr1-harness-design.md</code>, sections 4 and 5.
- No server write path yet: <code>backend/internal/core/adapters/postgres/events.go</code> only has <code>nextEventSeq</code> and <code>appendCreatedEvent</code>. No frame type for reactions in <code>proto/frame.go</code>.
- No client reaction code yet: <code>frontend/src/chat/browser-runtime.ts</code> line 155, <code>TODO(reactions)</code>.
- Zalo reactions: <mention url="https://app.notion.com/p/417c53c1d44c81f4a608f463508638fd">Zalo PC: Messaging Design Trade-offs (1:1, Group, Reactions)</mention>, section 4.
</toggle>

## KR check: can this design meet the five KRs? (checked 13 Nov 2026)

<callout icon="🔎" color="gray_bg">
Each KR from the MVP requirements, checked against this page and the current code. Thresholds are the ones in the test harness (<code>KR1</code> in <code>frontend/tests/helpers/reaction/contract.ts</code>). "Covered" means the design, once built, should pass; it is not measured yet.
</callout>

### The short version

- <b>Covered:</b> multi-device sync (KR3), offline catch-up (KR4, once unsent clicks are on disk), spam on one message (KR2).
- <b>Not yet covered:</b> animation fps (KR1), because this page does not say how animations are drawn and "noise scenario" is not defined. The shared DAL (KR5) is only partly covered, because the schema changes were written for SQLite only (now fixed in Part 1).
- <b>Two questions for the PO:</b> is the spam limit per message or per user, and what is the "noise scenario"?

| KR | Verdict | Why | Added to the design |
| --- | --- | --- | --- |
| <b>1. Animation</b> ≥ 50 fps, 0 long tasks > 50 ms in the noise scenario | <b>Not yet covered</b> | The database and network already run off the UI thread, so they cannot block a frame. Nothing on this page said how the animation itself is drawn | Rules A1-A3 below. Define "noise scenario" (still a placeholder in the harness spec) |
| <b>2. Spam</b> 20 taps/s → ≤ 2 requests/s, fps ≥ 50 | <b>Covered for one message</b> | An unsent tap is replaced by the newest one, and one request at most every 600 ms per message, so at most 2 in any 1 s window | If the limit is per user: rule S1 below. Without it, spamming 5 messages could send about 8 requests a second |
| <b>3. Multi-device sync</b> no loss or duplicate, p95 ≤ 1 s | <b>Covered</b> | Retries reuse the <code>op_id</code> and the server drops copies. <code>base_revision</code> rejects stale changes; a revision never goes down. The server pushes right after the commit; a backup sweeper retries every 100 ms. At 50 ± 25 ms network delay, about 200-300 ms is realistic | Nothing. Measure on the real client |
| <b>4. Offline → online</b> no lag, no replayed animation, nothing lost | <b>Covered once built</b> | <code>event_cursor</code> fetches every change after it, so nothing is skipped. Received frames never autoplay. Own unsent clicks survive a reload once they are <code>outbox</code> rows | Rules C1-C2 below. Needs the offline milestone (clicks on disk), not only 19 Nov |
| <b>5. One DAL</b> for SQLite and IndexedDB, no long task from DB reads and writes | <b>Partly covered</b> | Both run off the UI thread: on PC the chat runs in its own process with SQLite in a DB worker; on web the chat and IndexedDB run in a Web Worker. One port, one conformance suite | Schema changes now listed for IndexedDB too (Part 1). Rule D1 below |

### Rules added to the design

<b>Animation (KR1)</b>

- <b>A1.</b> Download and decode each animation file when the catalogue loads, off the UI thread, never on first hover.
- <b>A2.</b> Play only reactions that are on screen, with a small cap on how many play at once. Everything else shows the static image.
- <b>A3.</b> Draw the animation without layout work on each frame (transform and opacity only, or a canvas). A missing or slow file falls back to the static image.

<b>Spam (KR2)</b>

- <b>S1</b> (only if the KR means per user). One send budget per user: at most 2 frame requests in any 1 s, shared by all messages. Extra taps keep replacing the unsent op, so the last tap still wins.

<b>Catch-up and bursts (KR3, KR4)</b>

- <b>C1.</b> When catching up, keep only the latest frame per message from each page of events, then save the whole page and <code>event_cursor</code> in one transaction. 50 changes become one write, not 50.
- <b>C2.</b> Live events in a busy group are saved together (one write per short batch, not per event) and the screen updates at most once per frame. Received frames never animate.

<b>Data layer (KR5)</b>

- <b>D1.</b> UI-side code does not read or write the database directly. On desktop, the old UI cache (<code>cache-db.ts</code>, IndexedDB in the window process) is the one exception left; it is already planned for removal (harness spec, piece 4) and must not gain reaction data.

### Does it scale beyond the test numbers?

- <b>Server:</b> each frame change is one short Postgres transaction, under one lock per chat. Hundreds a second in one chat is fine, and different chats run side by side.
- <b>Big group, everyone reacting:</b> every client gets a stream of events. Rules C2 and "no autoplay" keep that smooth.
- <b>With the parallel send (Part 3):</b> frame ops share the send path but do not need <code>dev_seq</code>. <code>base_revision</code> already orders changes to one message.

<toggle heading="h4">
Evidence

- KR thresholds: <code>frontend/tests/helpers/reaction/contract.ts</code>, <code>KR1</code>: <code>fpsMin 50</code>, <code>longTaskMs 50</code>, <code>spamTapsPerSec 20</code>, <code>spamMaxReqPerSec 2</code>, <code>convergenceP95Ms 1000</code>, <code>latencyOneWayMs 50</code>, <code>latencyJitterMs 25</code>, <code>offlinePeerChanges 50</code>, <code>offlineLocalOps 5</code>, <code>dalWrites 1000</code>, <code>frameOpThrottleMs 600</code>.
- Spam measured "on one message", any rolling 1 s window: harness spec <code>frontend/docs/superpowers/specs/2026-11-05-reaction-kr1-harness-design.md</code> line 70. "Noise scenario is not defined anywhere yet": line 23.
- Push right after commit, sweeper as backup: <code>backend/internal/core/application/delivery/scheduler.go</code> line 84; sweeper <code>pollEvery = 100 ms</code>, <code>sweeper.go</code> line 24.
- Web chat in a Worker: <code>frontend/src/renderer/web/main.tsx</code> line 11. Desktop chat in its own process: <code>frontend/src/chat/chat-worker.ts</code>. SQLite in the DB worker: <code>frontend/src/db/db-worker.ts</code>.
- One port, two adapters, one conformance suite; <code>cache-db.ts</code> removal planned as piece 4: harness spec section 6.
- Tests ready to run against the real client: <code>frontend/tests/e2e/reaction/</code> (<code>animation-baseline</code>, <code>spam</code>, <code>sync-p95</code>, <code>offline-catchup</code>, <code>dal-ui-thread</code>).
</toggle>

## What has to be built for 19 Nov

| Side | Work |
| --- | --- |
| Server | New wire frames: frame select, frame remove, event push, event sync. The store function that runs checks 4 to 9 in one transaction. History pages that carry frame id and revision |
| Database | The Postgres changes in Part 2 (maintainer applies). Client schema migration in Part 1, including the <code>conversations</code> table if the offline chat list is in this milestone |
| Client engine | Pending ops in memory with replace and throttle, ACK and reject handling, event handler with the revision check, event sync on reconnect |
| Client UI | Frame picker, hover animation, pending / confirmed / failed states, static fallback |
| Demo | Optional (opinion): a small trace panel that lists each message's stages (saved, sent, ACK, committed) next to the Zalo diagram |

## Still to decide or verify

- <b>Spam limit: per message or per user?</b> The harness measures one message. If per user, add rule S1 (KR check).
- <b>What is the "noise scenario"</b> for KR1? Not defined in the requirements or the harness. KR1 cannot pass or fail until it is.
- <b>Shared frame or per-user reactions?</b> This page assumes shared. Needs your confirmation, and the PO's if the product intent differs.
- <b>Who may replace or remove a frame?</b> Proposed: any active member.
- <b>Offline chat list: decided yes (13 Nov).</b> Open: is it part of the 19 Nov work or the next milestone? It does not depend on reactions.
- <b>Sender names in groups offline</b> need a small <code>users</code> cache (user id → display name). Not proposed yet.
- <b>When do pending frame clicks move to disk?</b> Proposed: at the offline/reload milestone, as <code>outbox</code> rows with a <code>kind</code>.
- <b>After a conflict, retry or roll back?</b> Proposed: roll back and let the user click again, so we never overwrite a frame the user has not seen.
- <b>Autoplay for receivers?</b> Proposed: no, static until hover.
- <b>Is "no frame" a state the product wants</b>, or does a message keep a frame once it has one?
- <b>Checked 13 Nov:</b> the ACK is saved as two transactions in order (message + cursor, then outbox), not one. Safe because of dedupe. The web client sends no DELIVERED at all.
- <b>When to build the parallel send?</b> It is a client-only change: <code>dev_seq</code> and <code>inc</code> on SEND, handle <code>out_of_order</code>, drop the one-per-chat wait, send while the outbox saves. It does not depend on reactions. Proposed: before or beside 19 Nov, because frame ops will use the same send path.
- <b>Where to keep </b><b><code>inc</code></b> (the random id that <code>dev_seq</code> counts within). Proposed: the <code>ids</code> table, made new when the outbox is empty.
- <b>Can't tell from Zalo's client:</b> how its server stores messages and reactions. Part 2 follows Zalo's ideas, not its server tables.

## Sources

- <mention url="https://app.notion.com/p/417c53c1d44c81529982f90fb452be6a">Zalo PC: Message Sequence Flows</mention>
- <mention url="https://app.notion.com/p/417c53c1d44c8179aad4d44c7ea1c37c">Zalo PC: Database Table Design</mention>
- <mention url="https://app.notion.com/p/417c53c1d44c81f4a608f463508638fd">Zalo PC: Messaging Design Trade-offs (1:1, Group, Reactions)</mention>
- <mention url="https://app.notion.com/p/417c53c1d44c8174a98ac20ad331823c">Zalo PC send flow: what the code actually does (checked 13 Nov 2026)</mention>
- <mention url="https://app.notion.com/p/417c53c1d44c8141a036ee247bb569ff">Zalo PC receive flow: what the code actually does (checked 13 Nov 2026)</mention>
- <mention url="https://app.notion.com/p/407c53c1d44c81c69734ea00fc64eefe">Reaction Chat — 6-Week MVP Requirements (v1.1 — Concise)</mention>
- <mention url="https://app.notion.com/p/417c53c1d44c81539b05c7aa3188ec9d">Zalo PC reliability: lost, duplicated and out-of-order messages (checked 13 Nov 2026)</mention>
- <mention url="https://app.notion.com/p/417c53c1d44c8107875ad226276590e7">Zalo PC: why history lives on the device, not the server (checked 13 Nov 2026)</mention>
- <mention url="https://app.notion.com/p/417c53c1d44c81f1b67ac8adf8b0926e">Zalo PC message time and server routing: what the code does (checked 13 Nov 2026)</mention>
</content>
</page>
