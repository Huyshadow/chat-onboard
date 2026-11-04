# Chat storage: SQLite messages, drafts and search

Status: Approved by the user on 2026-10-27. Product code has not changed.

## Intent and scope

Remove the desktop renderer's duplicate IndexedDB message store while preserving
conversation history, text drafts and message search. Keep the learning app easy
to trace: renderer → validated preload/DAL port → SQLite worker.

The user asked to keep IndexedDB useful for browser uploads, and requested a
Superpowers spec and plan, TDD and subagent execution. The approved scope is two
separate changes: desktop storage simplification first; browser upload persistence
as a follow-up.
This document specifies the desktop change. It does not implement browser uploads.

## Current behavior

- `cache/cache-db.ts` opens `deskflow-chat` version 2. It stores at most 200
  accepted text messages per visited conversation and unsent composer drafts.
- `useConversationMessages.ts` paints cached text, then loads authoritative
  messages through `desktop.chat.messages`. The cache omits attachments.
- `useDraft.ts` restores drafts, debounces saves by 300 ms and saves on unmount.
- The renderer search worker scans cached bodies, using `foldTerm` for accent
  and case folding and requiring every query word to occur as a substring.
  Results are the newest 50 matches. Pending outbox entries are excluded.
- `ChatPanel.tsx` clears the current IndexedDB identity on successful sign-out.
- IndexedDB keys use `user@server`; desktop SQLite files use `user@device`.
  Main reuses a device only for the same user/server and creates a new device
  after sign-out or an account/server switch.
- SQLite bodies and attachment metadata are encrypted. Renderer cache bodies
  and drafts are currently plaintext IndexedDB values.
- Browser `web/WebChat.tsx` is a separate UI. It does not use this cache and
  currently holds composer text in React state. Its bridge sessions use memory.
- Attachment bytes use `src/main/media/media-cache.ts` on the filesystem.

## Alternatives considered

1. **Recommended: move drafts/search to SQLite and remove normal IDB use.** One
   durable desktop store; search can cover all locally stored accepted messages.
   Requires schema, contract and renderer work plus draft migration.
2. Keep IndexedDB for drafts/search but remove the message preview. Less work,
   but search still needs duplicate text and retains the storage split.
3. Remove the cache together with drafts/search. Smallest patch, but loses
   existing features and is not the intended outcome.

## Storage boundaries

| Data | Desktop after this change | Browser |
| --- | --- | --- |
| Accepted messages and submitted outbox | Existing encrypted SQLite | Existing temporary bridge memory and backend SYNC |
| Unsubmitted text drafts | Encrypted SQLite | Existing React state for now |
| Search | SQLite worker over local accepted messages | No new search feature |
| Downloaded attachment bytes | Existing filesystem media cache | No new media cache |
| Pending browser upload bytes/progress | No new desktop store | Future dedicated IndexedDB upload store |

Do not introduce a generic storage adapter or make browser code depend on the
desktop DAL. No backend protocol or message ACK semantics change.

## Draft design

Add an incremental SQLite schema migration from version 1 to version 2. Fresh
databases apply the original schema and then the new migration; existing v1
databases preserve messages, outbox, IDs and cursors. The drafts table has a
primary key of `conv_id` inside the existing per-user/device database,
with encrypted draft text. Bind ciphertext to its table and conversation in
`aad.ts`; never store a plaintext draft or folded draft column.

Add validated desktop operations for loading and saving a conversation draft.
Their public payloads are `{ convId }` and `{ convId, text }`. Text preserves
whitespace and is bounded by `MAX_CHAT_BODY` (4,000 characters). Empty text
deletes the draft. A save response means SQLite committed the write.

Use the database already opened by trusted main-process configuration. The
renderer must not select another user's database. Preserve the existing device
rotation on account/server changes; no additional server column or server
propagation is needed in the DB protocol.

Draft persistence retains the 300 ms debounce and flush on conversation change.
Serialize saves per conversation so delayed saves cannot overwrite newer text.
Ignore stale loads after conversation/identity changes; a load must not replace
text typed while it was pending. React StrictMode must not save an empty draft
over an existing one. A successful send/attachment queue clears the draft; a
failed send retains it and the existing request-key retry behavior.

On persistence failure, retain the current composer text and display a draft
save error. Do not silently claim persistence or queue a draft as a message.

### Sign-out and reset

Preserve the current intent that sign-out clears drafts. Main quiesces window
draft writes, clears drafts while the DB is available, then closes it. Renderer
cleanup must not recreate cleared drafts. Sign-out must still work from locked,
failed or newer-DB screens: if clearing is impossible, report that local cleanup
was incomplete and proceed with the existing close/settings-clear/device-rotation
flow. Do not claim inaccessible files were purged. Account switches and late
responses must not write into the next account's store. Reset follows the
existing database/key reset flow, including its backup policy.

Before completing sign-out, persist a legacy-import suppression entry for that
`user@server` in main-owned settings, separate from the nullable active chat
configuration. Consult it before every legacy import, including after a new
device/database is created. If that settings write fails, report the failure
without claiming sign-out succeeded. Clean old IDB rows where possible, but a
blocked IDB must not trap a user in a session or resurrect a draft on later login.
These small migration flags contain identity keys only, never draft content;
they are not a new message store.

## Search design

Add a validated `desktop.chat.search({ query })` operation served by the existing
window DAL port. Query length is bounded by `MAX_QUERY_CHARS` (200). Blank or
whitespace-only queries return no hits without scanning. Results carry
`{ convId, seq, sender, body, ts }` and contain at most 50 entries.

Search accepted SQLite messages only, across all history present in that local
database, including conversations never opened in this renderer session. Do not
search pending/failed/uploading outbox entries or filenames. Use the existing
`foldTerm` behavior and all-word substring matching. Order by timestamp
descending, then conversation ID descending, then sequence descending for stable
ties. Selecting a hit keeps the current behavior of opening its conversation;
jumping to the exact historical message is outside this change.

Decrypt and fold bodies in the DB worker; do not add plaintext FTS, plaintext
folded text or a persistent renderer index. Add a matching timestamp/conversation/
sequence index in schema v2. Scan newest-first using keyset pages of at most 200
rows, stop after 50 matches, and yield between pages so ordinary DB operations
can run. Avoid a transaction spanning the entire scan. Search is a best-effort
view of locally committed history, not a snapshot across concurrent inserts.

The renderer keeps its 150 ms search debounce and ignores responses from older
queries or identities. Clear old hits when starting a new query and show errors
separately from a successful empty result. A DB close cancels active work before
it can read a replacement database. Unreadable encrypted rows are skipped with
the existing metadata-only warning policy; logs contain no message/draft text.
Measure a no-match query over a large fixture alongside a normal message read
to confirm yielding; do not claim a latency target without measurement.

UI copy becomes “Search local messages…” and “No local message matches.”

## Removing the renderer cache safely

Remove normal `useChatCache`, cached-first painting, cache props, `fromCache`,
the message IndexedDB writer and the search Web Worker/client. Move shared hit
types/contracts out of cache-specific modules. Render message pages directly
from the current DAL API, retaining attachments, pagination, scroll anchors,
hidden-tab coalescing, read marking and retry behavior.

Preserve old drafts through a small, isolated legacy importer. It may read the
old IndexedDB database only for the active `user@server` identity. Import valid
drafts in bounded batches through a validated DAL operation, encrypting them
inside SQLite. Use insert-if-absent semantics so an existing SQLite draft,
including a durable deletion marker during migration, wins over legacy data.
Do not truncate oversized or malformed legacy drafts silently: retain them in
the old database and report that they could not be migrated.

Gate draft restoration until that conversation's import attempt settles. New
typing always wins over an import, and failed import leaves the original IDB
draft intact. Only remove a source draft after its SQLite commit is acknowledged.
An interrupted cleanup is safe to repeat. Once migration for the active identity
completes, record completion in SQLite and remove that identity's cached message
rows. Other identities remain untouched until they are active. An absent old
database is a no-op; blocked/unavailable IndexedDB must not block chat history
or new SQLite drafts. Provide a retryable migration warning if old drafts cannot
be inspected. Dev and packaged origins migrate independently.

Never reuse the `deskflow-chat` database for future uploads. The legacy importer
is the only transitional desktop IDB access; normal messages, drafts and search
must continue working when IndexedDB is unavailable. Retain `fake-indexeddb`
only if the importer tests still need it.

## Browser upload follow-up boundary

A later spec can add browser file selection, Blob persistence and a dedicated
IndexedDB upload database scoped by account, server and conversation. It must
define quota failures, user cancellation, sign-out cleanup, reload recovery and
expiry. Persisted upload IDs/chunk progress are hints: resumption must reconcile
with server state and verify file identity. Local upload completion must still
be followed by chat SEND and its own ACK. This change adds no upload UI, queue,
service worker, browser offline-send guarantee or new HTTP endpoint.

## Acceptance criteria and TDD coverage

Implementation uses red → green → refactor for each behavior change. Reuse real
temporary SQLite databases for DB tests and existing port/component helpers for
boundary tests. Do not add source-text assertions or tests that only mirror moves.

1. v1 upgrades and new databases open; existing history/outbox/cursors survive;
   newer schema versions remain rejected.
2. Drafts survive reopen, remain encrypted, reject tampered ciphertext and stay
   isolated by user, server and conversation. Empty saves delete; oversized
   saves fail validation. Saving drafts never mutates the submitted outbox.
3. Slow loads, rapid edits, StrictMode, successful/failed sends, conversation
   switches, sign-out failures and late writes preserve the specified draft behavior.
4. Search finds accented/case-varied text outside the old 200-message cache,
   requires every word, returns the newest 50 deterministically, and excludes
   outbox entries. Blank/oversized queries, unreadable rows, DB closure and
   overlapping queries behave as specified. Ordinary reads can run between pages.
5. Legacy import survives interruption and cleanup failure, never overwrites
   newer drafts/deletions, and never clears another identity. Missing, blocked,
   malformed and unavailable IndexedDB do not break normal SQLite-backed chat.
   Sign-out followed by sign-in cannot resurrect a legacy draft even when IDB
   cleanup failed; blocked DB/key states still permit sign-out with a warning.
6. Renderer history, attachments, pagination, visibility/read tracking and
   request-key retries retain existing behavior without normal cache access.
7. Browser behavior and filesystem media-cache tests continue passing.

## Verification and execution handoff

Use Node 24 and pnpm 10.33. Run targeted red/green tests first, then `pnpm lint`,
`pnpm typecheck`, `pnpm test`, `pnpm web:build` and
`pnpm exec vite build --config vite.renderer.config.ts --outDir .run/renderer-check`.
HTTP tests blocked by loopback EPERM require escalation and rerun.

Because desktop DAL/preload/schema behavior changes, also package Electron and
exercise draft reopen, local search, account switches and attachments with the
packaged app. Run the real-backend browser/desktop check when that backend is
available; fixture success alone is not evidence about the external backend.
Update README, renderer reading order, message-flow docs and agent rules that
currently describe the message cache/search worker.

After the user reviews this spec, write the detailed implementation plan using
Superpowers writing-plans. Preserve the user's selected execution method:
subagent-driven implementation with TDD, per-task spec/code review, then final
integration verification. Product code and implementation tests start after the
spec and plan review gates. Keep existing unrelated working-tree changes intact.
