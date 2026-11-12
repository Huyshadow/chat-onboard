# Client-First Migration — Design

**Date:** 2026-11-12
**Status:** Draft for review
**Target:** [Chat Onboard — Client-First Design: Tables, Flows & Migration](https://app.notion.com/p/415c53c1d44c81e2a2c3dc2dd0222b8a) (the "design page")
**Principles:** [Database Design Principles — Staff Engineering Playbook](https://app.notion.com/p/415c53c1d44c81ffb579e6f8cf392b5d) (the "Playbook")
**Backlog:** #101–#126, plus #142 and #143 (#127–#141 were closed as duplicates)

## 1. Goal

Move chat-onboard from today's server-read-model chat to the client-first target on the design page. Every device keeps its full chat locally (SQLite in Electron, IndexedDB in Chrome), and Go + PostgreSQL authorize, deduplicate, order and replay shared events.

The design page is the target and the repo is the baseline. Where they differ, the difference is migration work, not a doc fix.

This spec covers:

- The order of work across client and server.
- The client local-schema migration (C2) in detail.
- The batch of server **DB change requests (DCRs)** and what each one touches, including the e2e suites.

The detailed implementation plan covers C0–C2 only. C3, C4 and the server track get their own plans later.

## 2. Decisions locked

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

## 3. Structure: two tracks

### Track C — client (no server or DB changes)

| Phase | Issues | What |
|---|---|---|
| C0 Contracts | #101, #102, #124 | Commit D1–D10 to the repo, define the event envelope and projection rules, take baseline tests, add feature flags |
| C1 Domain | #108 | Shared client domain plus a versioned event projection (message created, reaction set/unset, read) |
| C2 Local DBs | #109, #110 | SQLite v3→v4 and IndexedDB v1→v2 to the eight design-page tables (§4) |
| C3 Send path | #111, #113, #114, #115 | Stable `client_msg_id` and `request_key`, atomic pending bubble + `client_outbox`, single Chrome writer, bounded retries, Electron fallback journal |
| C4 Replay | #112 | `application/engine.ts` moves to `event_seq`. Each page is applied and the cursor advanced in one local transaction. Periodic watermark check |

### Track S — server (blocked on DCRs)

When Huy has applied the DCRs (§6), Claude writes the Go for #103–#107 plus two new issues: membership stints and `user_events` discovery. Neither is covered by an existing issue, and both are P0 on the design page.

### Later, out of this plan

#116, #118, #120, #122, #126, #142, #143.

### Handoff

The DCR batch document goes to Huy right after C0, so the review runs in parallel with C1–C3. Each Track S task begins with "⏸ wait for DCR-n applied".

## 4. C2 — local schema migration

Each store migrates in **one versioned step**, and each step runs in a single transaction. A crash midway leaves the old schema intact. Migrations only go forward. Rollback means turning the flag off, never downgrading the schema.

### 4.1 Electron SQLite v3 → v4

This is a new `if (version < 4)` block in `frontend/src/db/adapters/sqlite/schema.ts`, inside the existing `BEGIN IMMEDIATE`.

| Target | Filled from v3 |
|---|---|
| `messages` (PK `local_id`) | SQLite can't change a PK, so the table is rebuilt (`messages_v4` → copy → drop → rename). Existing rows get a deterministic `local_id = 'm:' ‖ conv_id ‖ ':' ‖ seq`, so a re-run produces the same IDs. `state = 'acked'`. Renames: `seq`→`message_seq`, `sender`→`sender_user_id`, `ts`→`created_at`. `sender_device_id` stays NULL until the next sync fills it. |
| Pending bubbles | Each v3 `outbox` row also becomes a `messages` row with `state = 'pending'`, `message_seq` NULL and `local_id = client_msg_id`. |
| `client_outbox` | Copied from `outbox` with `op_id = client_msg_id`, `kind = 'send'`, `attempts = 0`. Adds index `(state, next_retry_at)`. Keeps `position` and `ts`. |
| `messages.request_key` | Taken from `ids.recentRequests` (the last 64 pairs). That key is then deleted. |
| `conversations` | Built from `conv_state`, with `last_msg_seq = last_seq`. `kind` and `title` are NULL until the directory or sync fills them (see deviation below). |
| `read_state` | One row for the signed-in user, from `conv_state.read_seq`. |
| `conversation_members`, `message_reactions`, `sync_cursors`, `user_sync_cursor` | Created empty. |
| `conv_state` | **Kept** as the interim cursor (D7). Dropped in #143. |
| Indexes | All of the client indexes from design page §10: UNIQUE `(conv_id, message_seq)`, UNIQUE `server_msg_id`, UNIQUE `(sender_user_id, sender_device_id, client_msg_id)`, UNIQUE `request_key` (all partial on NOT NULL), and `(conv_id, created_at)` where `message_seq IS NULL`. `messages_search_order` becomes `(created_at DESC, conv_id DESC, message_seq DESC)`. `messages_media` stays. |

The sealed-at-rest columns and the AAD scheme don't change.

### 4.2 Chrome IndexedDB v1 → v2

This is `upgradeChatDb` with `oldVersion < 2` in `frontend/src/chat/adapters/storage/indexeddb-schema.ts`.

- **Re-keyed stores.** A keyPath can't change, so inside the upgrade transaction the old `messages` and `outbox` stores are copied into temporary stores, deleted, and recreated under their final names. The mapping matches SQLite, in camelCase.
- **New stores:** `conversations`, `conversationMembers`, `messageReactions`, `readState`, `syncCursors`, `userSyncCursor`.
- **Unique indexes on optional fields** act as partial indexes, because a record with a null key is left out of the index.
- `convs` stays as the interim cursor.

### 4.3 Untouched

`drafts`, `ids`/`meta` (apart from `recentRequests`), the renderer `deskflow-chat` cache, `chat-session`, and body encryption as it works today (sealed in SQLite, plaintext in IndexedDB).

### 4.4 Deviation from the design page

`conversations.kind` is **nullable** on the client until the directory or the first sync fills it. Migrated rows have no source for it.

### 4.5 Code that changes with C2

- `frontend/src/db/adapters/sqlite/queries.ts`
- `frontend/src/db/adapters/sqlite/database.ts`
- `frontend/src/chat/adapters/storage/indexeddb-store.ts`

The persistence port keeps its shape for the engine, so C2 doesn't change behaviour. C3 is where the code starts using the new tables.

## 5. Interim sync and cutover

| Stage | Cursor | Source | Reactions / read |
|---|---|---|---|
| Interim (after C4, before Track S) | `conv_state.cursor` (message seq) | Today's SYNC frame. Each message is projected as `message_created` | Today's existing paths |
| Cutover (after DCR-0, DCR-1, DCR-2, DCR-7 and #106) | `sync_cursors.last_event_seq` | `SYNC_EVENTS`, switched inside `adapters/server/engine.ts` only | Through replay |

At cutover each chat bootstraps once: `BOOTSTRAP_START` → capture H → replay through H → tail after H, applying each page and its cursor atomically. `user_events` discovery (DCR-5) runs before per-chat bootstrap.

Interim limits, all gone after cutover:

- Reactions and read state don't arrive through replay.
- There is no discovery of new chats.
- There is no resync-required handling.

## 6. DB change request batch

**Delivery.** All DCRs go into one document: `docs/superpowers/specs/2026-11-12-cf-dcr-batch.md`. Claude writes it after C0 and pings Huy. Claude never edits `backend/migrations/001_init.sql` and never runs DDL.

**Each DCR contains:**

1. **Why**, citing the design page section and the issue it unblocks.
2. **Proposed DDL**, guarded and idempotent, ready to append to `001_init.sql` under a milestone header.
3. **Backfill**.
4. **Invariants touched**: the `Messages.Append` order, the outbox sweeper lease, `conv_id % 16`.
5. **Go code** Claude changes once the DCR is applied.
6. **E2E impact** (§7).
7. **Rollback** and a **verification query**.

**Order.** Each DCR builds on the ones before it.

| DCR | Change | Unblocks |
|---|---|---|
| 0 | Rename `observation_events`→`sync_events`, `outbox`→`event_outbox`, `conv_members`→`memberships` | Everything after it |
| 1 | `conv_event_counter` → `conv_counters`, adding `next_message_seq`, backfilled from `max(seq)+1` | #103 |
| 2 | `sync_events`: `event_id` uuid, `client_event_id`→`op_id`, `payload_version` + `replay_payload` jsonb, backfilled from the typed columns (the typed columns stay until #143). A `message_created` payload carries `messages.sealed` (base64) unchanged, so CLI E2EE, and later GUI E2EE, keep working through replay and bootstrap. Recall still blanks it | #103, #106 |
| 3 | `message_reactions.active` + per-reaction `revision`; UNIQUE `(conv_id, server_msg_id)` on `messages` | #105 |
| 4 | `memberships` per stint: `joined_event_seq` / `left_event_seq`, PK `(conv_id, user_id, joined_event_seq)`, partial UNIQUE on the open stint, index `(user_id, conv_id)` on the open stint, `version`. `read_seq` moves to a new `read_state` table | #106, #107, new issue |
| 5 | `user_events` + `users.next_user_event_seq` | New issue (discovery) |
| 6 | `command_dedupe` + BRIN on `created_at` | #104 |
| 7 | `conversations.min_event_seq` + `direct_pair_key` (partial UNIQUE where direct) | #106, #107 |
| 8 | Optional: `event_outbox.state`, `auth_sessions.last_used_at` | Low priority |

DCR-0, DCR-1 and DCR-4 change what `Messages.Append` and the sweeper touch. Their documents show the new transaction order step by step next to the current one, so Huy can check them against the invariants in `backend/CLAUDE.md`.

## 7. E2E impact

The UI and API e2e suites rely only on public behaviour. The Go e2e harness (`backend/e2e`), however, writes raw SQL against today's schema. So each DCR's code change also has to update the harness, in the same PR.

| Spot | Today | Affected by | Change needed |
|---|---|---|---|
| `backend/e2e/harness_test.go:259`, the per-test `TRUNCATE` | `observation_events, conv_event_counter, …, outbox, …` | DCR-0, DCR-1 (renamed); DCR-4, DCR-5, DCR-6 (new tables) | Use the new names. Add `read_state`, `user_events`, `command_dedupe`. Reset `users.next_user_event_seq`. Without this, a reused `op_id` from one test gets deduplicated in the next |
| `harness_test.go:264`, membership reset | `DELETE FROM conv_members …` | DCR-0, DCR-4 | Use `memberships` and keep the stint-aware filter. Also clear `read_state` |
| `backend/e2e/direct_test.go:53` | `SELECT count(*) FROM outbox` | DCR-0, DCR-8 | `event_outbox`. With DCR-8, count `state = 'pending'` instead of all rows |
| `direct_test.go:314,318` (TestDemo12MembershipCache) | Positional `INSERT INTO conv_members VALUES (1, 'carol')`, then `DELETE` | DCR-0, DCR-4 | Name the columns and give `joined_event_seq`. Remove by setting `left_event_seq`, not by deleting, so the test still exercises the membership cache through a real leave |
| `direct_test.go:356` (TestQuoteHeavySync) | Raw `INSERT INTO messages`, which skips `Append` | DCR-1, DCR-2, DCR-3 | The UNIQUE `server_msg_id` is fine (`gen_random_uuid()`). Seed `conv_counters.next_message_seq` past 200 so a later send can't collide |
| `backend/e2e/auth_test.go:275,360` | Counts `auth_sessions` | DCR-8 | None |
| `frontend/tests/e2e/web-auth-live.spec.ts:39` | Counts `messages` by sender and body | — | None |
| `frontend/tests/e2e/db.spec.ts:108` | Asserts `PRAGMA user_version = 3` after upgrade | **C2** | Change to 4, and also check that v3 rows come through as `messages.state = 'acked'` |
| Rest of `frontend/tests/e2e` (Electron, web, reactions, multi-tab lock) | UI and API only | Wire protocol changes only | None in Track C. Re-run at the `SYNC_EVENTS` cutover |

**Running them.** `backend/scripts/e2e.sh` uses its own `chat_e2e` database and Redis DB 2, but some drills pause Redis, so never run a demo alongside it. The Go suite uses `internal/testenv` (local test Postgres and Redis). Running it is allowed once a DCR has been applied.

## 8. Testing

- **C2 fixtures.** Take a SQLite v3 file and an IndexedDB v1 database, migrate them, and assert the rows, keys and indexes.
- **Re-running the migration** changes nothing.
- **A forced failure halfway through** rolls everything back.
- **Existing tests** still pass. The only expected edit is `db.spec.ts:108` (§7).
- **Uniqueness checks.** IndexedDB conformance tests check the partial-unique behaviour of `server_msg_id`, `request_key` and the sender/client-message key.
- **Track S.** Each DCR's Go change ships with its integration tests and the e2e harness edits from §7, run with `scripts/e2e.sh`.

## 9. Open questions (the design page still marks these open)

1. **Orphan reactions.** What cleans up reactions whose parent message is never cached (§2, §7)? Proposal: drop them when their chat's history is pruned locally. Revisit in C4.
2. **Retention values.** The client's maximum retry age of 7 days and the server's `command_dedupe` retention of 30 days are still marked "to confirm". C3 makes the client value a config constant.
3. **`request_key`.** Do we keep it if `client_msg_id` is generated at compose time (§10)? C3 decides. C2 creates the column either way.
4. **Sequencer coexistence** with `conv_counters.next_message_seq` (Playbook §4). Contention needs measuring on a 1,000-member group (#120) before DCR-1's Go change goes live.
5. **Stint history gap** (Playbook §4). `messages` carries only `message_seq`, so a snapshot can't hide history between stints. Fix this before any event pruning raises `min_event_seq`.

## 10. Playbook checklist

| Item | Where |
|---|---|
| Each table owns one fact | C2 maps `conv_state` → `conversations` + `sync_cursors` + `read_state`; DCR-4 moves `read_seq` out |
| Composite uniqueness, not per-column | §4.1 indexes; DCR-3 |
| Partition-ready keys on `messages`, `sync_events`, `event_outbox` | Kept by DCR-0 (renames only) and DCR-2/3 (keys lead with `conv_id`) |
| Retention and resync path | DCR-7 + §5 |
| Client retry age < dedupe retention; set/unset commands | D10, open question 2, DCR-6 |
| Migration and rollback plan for each change | §4 (forward-only plus flag), the Rollback section in each DCR |
| Open trade-offs marked as pending | §9 |
