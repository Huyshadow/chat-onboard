# Handoff: Zalo PC DB and message flows (verified pass)

## Goal
Explain how Zalo PC (macOS, Electron, v26.11.10) stores data, and show send, receive and gap-sync as sequence diagrams. Every step must be confirmed from code or marked unresolved.

## Where things are
- `research_notes/zalo-pc-db-guide.md`: the main guide.
  - Sections 7 (send), 8 (receive) and 8b (gap sync) are traced to exact modules and functions.
  - Section 9 lists what is still unknown.
  - Section 10 summarizes who writes each DB.
  - "How this was verified" lists the method and module ids.
- `research_notes/zalo-pc-db-writers.md`: the full per-table writer map (module, method, op, trigger), each row tagged [observed] or [unresolved].
- `research_notes/zalo-tools/`:
  - `split.mjs`: splits a webpack bundle into one file per module. Uses oxc-parser from `../rea/node_modules`.
  - `writers.py`: regex lead list of DAL writes per table.
  - `show.py`: prints that list.

## How to rebuild the working copy (the scratchpad from this session may be gone)
1. `npx --yes @electron/asar extract /Applications/Zalo.app/Contents/Resources/app.asar <newdir>/app`
2. `node --max-old-space-size=8192 research_notes/zalo-tools/split.mjs <bundle.js> <outdir>`. Run it for each of these:
   - `pc-dist/lazy/default-login-main-startup-shared-worker-znotification.*.js`
   - `pc-dist/sync-v2-sub-worker.*.js`
   - `pc-dist/trust-worker.*.js`
   - `pc-dist/lazy/default-main-startup-shared-worker.*.js`
   - `pc-dist/lazy/main-startup.*.js`

   Merge the outputs into one directory. File names encode `+` as `_2b` and `/` as `_2f`.
3. Pretty-print a module before reading it: `npx prettier --parser babel <mod>.js`
4. rea, if needed: `node scripts/rea.mjs analyze-javascript-application <dir> --artifact-format directory --source-paths-json <list.json> --detail summary --evidence_output <new file> --integrity-policy record-and-continue --format json > out.json`. Pass the file list with `--source-paths-json`, because zsh does not word-split a `$args` string. rea leaves about 17.7k unknowns on this minified code, so confirm call chains by reading the source.

## Key modules
- Send: `Em8I` (ChatBox `_sendMessage`, `_showLocalMessage`, `_sentMessage`), `XS0u` (ZStorage `addLocalMessage`, `_addMessages`), `bdot` (`updateMessageSendSuccess`), `/7c0` (messageDBHandler), `dThN.sendMsgObject`, `fBUP` (HTTP API), `ZK3Q` (E2EE send), `L9za` (stage enum).
- Receive: `8RMw` (socket), `fdn9` (chat handler), `dThN._processChatMessages`, `RZHG` (ConvMsgStatus), `Qtro` and `A9FD` (cmd numbers).
- Gap sync: `3OF5` (range triggers, class `hde`), `default-main-startup-shared-worker` (range manager and repository), `l6ff` (conversation sync), `gJ9g` (range tasks), `O/Ad` → `+bsT` (phone sync service), `Z182` and `0Qt+` (split logic and enums), `6Lm6` (Sync schema).
- Registry: `+ExH` and `ycTR` (15 DB handles). Partition naming is in `utility-process-sqlite.js` (`computePartitionName`).

## Main findings
- The temp message is inserted into `Core.Message` at send time. That insert and the HTTP send run concurrently.
- Sends are HTTP POST, not WebSocket frames:
  - plain 1:1: `/api/message/sms`
  - plain group: `/api/group/sendmsg`
  - E2EE: `/api/e2ee/pc/message|group/<type>`
- `STAGE_3_ENCRYPT` only runs for `MSG_E2EE` messages.
- On success the local-id row is deleted and a row keyed by the server msgId is inserted (delete + insert, not UPDATE).
- Receive command numbers: 501 (1:1), 521 (group), 551/552 (E2EE). Received messages go through `Core.Message.insertMulti`. **Correction from continuation:** `XS0u.setMessage` saves the queue cursor after success **or after terminal retry exhaustion**, before rejecting/discarding the batch. Do not claim cursor saving proves persistence.
- Delivered and seen per-member watermarks go to `MsgInfo.ConvMsgStatus`, one row per conversation; inbound receipt processing also updates `Core.Message.status`. The `MsgInfo.MsgInfo` table (`seenUids` / `deliveredUids`) has no writer.
- Plain delivered/seen receipts are HTTP POST through `dThN → fBUP`, with v1/v2 endpoints and optional batching; see the receipt evidence.
- Gap sync pulls history from the user's phone. Its dedicated insertion route is `CdmT → Cv+n → gogR → Core.Message.insertMulti(replace:false)`; partial failed IDs alone do not mark `batchLost`. Range reasons: first_login, e2ee_change_device, overflow_queue, db_corruption, first_sync, full_resync.
- `Core/Message/<convId>.db`: one file per conversation, and the file name is the conversation id (groups start with `g`).
- Reaction and Trust: four tables each (previously unresolved).
- `file` / `image` / `link` go to Core or Media depending on the remote flag `change_media_db.should_use_new_media_db_flow`.
- The shared DBs are plain because `buildSharedState(){}` is empty.

## Continuation results (2026-11-12)

Start with the updated guide, then these evidence notes:

- [Failed sends and conversation columns](zalo-send-conversation-evidence.md): ordinary failure deletes the temp row and inserts a new local `MSG_FAIL` row with resend metadata; recognized server errors, cancellation and invalid groups have distinct branches. Conversation merge rules and the persisted-column allowlist are traced through `3OF5 → TeMN`. A message insert and conversation write are separate operations.
- [Receipts and phone import](zalo-sync-receipts-evidence.md): exact outgoing plain receipt calls and the direct worker-to-Core import chain; distinguish the import worker from `XS0u`'s separate `SYNC_MOBILE_DB` branch.
- [Public web storage](zalo-web-storage-evidence.md): unauthenticated `chat.zalo.me` build declares v26.11.10, defaults absent adapter settings to IDB, and includes concrete IndexedDB open/store/put code. Account-specific runtime choice remains unobserved. `web.zalo.me` DNS failed; no redirect was observed.
- [Public-source report](zalo-public-research.md): official storage/sync documentation, the April 2022 E2EE whitepaper versus present deployment wording, original forensic-publication metadata and historical VNG architecture presentations. No version-matched public proof of the current server implementation or complete desktop schema was found.

The original four structural questions and both research tracks now have dedicated evidence reports. Read each report's unresolved section before extending a claim to runtime behavior. The original stopped research agents left no report; `zalo-public-research.md` is the new continuation's report.

### Rebuild additions and evidence identities

- The previous scratch copy was available in this continuation at `/private/tmp/claude-501/-Users-lap15231-Desktop-Onboarding-Project-chat-onboard/4ffbaf6f-caf5-42af-9257-795520391232/scratchpad`. Treat it as temporary; retain the rebuild procedure above.
- Phone importer caller `CdmT` is in the **shared-worker bundle**, which was missing from the old merged module selection. Split `pc-dist/shared-worker.*.js` as well; retain chunk identity when duplicate module IDs exist. The receipt/import evidence gives the worker chain and hashes.
- `zalo-tools/desktop-continuation-manifest.json` records desktop artifact/module hashes. `zalo-web-storage-manifest.json` records public CDN URLs, scratch paths and hashes without vendoring downloaded source bodies. Revalidate hashes after rebuilding.
- New REA evidence and static coverage limits are documented in the web report. The prior desktop REA parent is `ev_bd7bcd64416549cd24e0e4e94889d50297690e17b84beab969607d27fdbfefb4`; it does not automatically validate newly read modules.

### Still intentionally unknown or bounded

Per-user cipher-key sourcing, KDF and page settings remain excluded. Runtime delivery guarantees, retry-discard frequency, current E2EE rollout, account-specific web state, inaccessible forensic full text and the present backend implementation are not established by static client code. Remaining legacy writer-map gaps keep their unresolved tags. See guide §9 and each evidence report for exact boundaries.

## Constraints (keep these)
- Follow the repo's `CLAUDE.md`: no connection strings or credentials in files or chat.
- Work on code and structure only. Do not decrypt the user's DBs or read message content. Do not extract or print key values (`pcik`, `pcek`, `zsafeStorageKey`, safeStorage). Leave the per-user key source, KDF and page settings unknown.
- Change an [inferred] tag to [observed] only when the code confirms it.
