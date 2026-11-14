# Handoff: Q&A on the Zalo PC knowledge graph (send / receive, DB focus)

## Which graph to use (important)
- USE: `research_notes/zalo-pc-notion/.ua/knowledge-graph.json`, project "Zalo PC — Message Flows & DB Design".
  - Built from `zalo-pc-message-sequence-flows.md` and `zalo-pc-database-table-design.md` in the same folder (Notion snapshots, 2026-11-13).
  - 59 nodes, 162 edges, 7 layers, and a 10-step tour.
  - Fresh: built at commit b207d90, after both source pages were last edited.
  - The user views it on the dashboard at http://127.0.0.1:5175/.
- DO NOT USE: `chat-onboard/.ua/knowledge-graph.json`. That is the chat-onboard Go/React code graph, not the Zalo research. The last session answered from it by mistake.
- Run /understand-anything:understand-chat from `research_notes/zalo-pc-notion/` so it picks up the right `.ua/`.

## What the user wants
Understand how Send and Receive work in Zalo PC, with the focus on **which DB tables each step reads and writes**.
Open question: when they said "Reaction", did they mean the Reaction DB (`Reaction.reaction`, PK rMsgId), or was it a typo for "research"? Ask.

## Already answered (summary)
- **Architecture**
  - The UI never touches SQLite. ZStorage sends every query over a MessagePort to a SQLite utility process (SQLCipher, WAL).
  - There are 17 logical DBs.
  - The conversation id ties everything together: 1:1 = the other user's id, group = `g`+id.
  - Messages are stored one file per conversation, `Core/Message/<convId>.db`. Partitions are tracked in `Meta.partition_key`.
  - There are no foreign keys.
- **Send**
  - Temp row INSERT (MSG_LOCAL, src LOCAL, not awaited) runs in parallel with the HTTP POST.
  - Success: DELETE the local id, then INSERT under the server msgId (MSG_SENT).
  - Failure: DELETE the temp row, then INSERT a new MSG_FAIL row (plus Core.TempBlob for a single photo).
  - The `Core.conversation` merge is a separate write and is not awaited.
  - A server echo (501/521) that arrives first cancels the HTTP request.
- **Receive**
  - WebSocket frame → decrypt if E2EE (e2ee_session + e2ee_deciphered in one transaction).
  - The delivered receipt is POSTed immediately.
  - Dedup key is `uidFrom_cliMsgId`; the smaller msgId wins.
  - `insertMulti(replace:true)` writes into Core.message, with retries.
  - Then `saveChatData` saves the cursor. **The cursor is saved even when the batch is discarded.**
  - Side writes are separate, with no shared transaction: Media, Core.notifications, Res, Core.conversation, unread_conv, preview_message, MsgInfo.unreadInfo.
- **Receipts**
  - Outgoing delivered/seen receipts are HTTP only (8 endpoints) and nothing is stored locally.
  - Incoming 502/522 receipts are stored twice: a `MsgInfo.ConvMsgStatus` watermark, and `UPDATE Core.message.status`.
    - That status UPDATE is the only real UPDATE on messages.
    - The two writes run under `Promise.allSettled`, so one can land without the other.
  - `MsgInfo.MsgInfo` exists but nothing writes it.
- **Phone gap sync**
  - Ranges live in `Sync.missing_message_range`.
  - Imports use `insertMulti(replace:false)`, so they never overwrite an existing row.

## Next steps
1. Confirm what "Reaction" meant. If it is the Reaction DB: the graph only has the table plus "written by the reaction manager cache flush". The flow is not traced, so read `research_notes/zalo-pc-db-writers.md` and `zalo-pc-db-guide.md`, or go back to the bundle (see `research_notes/zalo-handoff.md` for how to extract it).
2. Not traced anywhere yet: the writer of `Core.unread_conv`, and whether `numMsg` is a running count.

## Related files
- `research_notes/zalo-handoff.md`: the earlier handoff for the code-reading pass (bundle extraction, tools).
- `research_notes/zalo-pc-db-guide.md`, `zalo-pc-db-writers.md`: the detailed, verified guide and the map of who writes each table.
