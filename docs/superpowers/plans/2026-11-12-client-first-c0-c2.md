# Client-First Migration C0–C2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Commit the client-first contracts and flags (C0), add the shared event domain and its projection (C1), and migrate Electron SQLite v3→v4 and Chrome IndexedDB v1→v2 to the eight design-page tables (C2), with no change in app behaviour.

**Architecture:** C0 is a repo doc plus a flag parser. C1 is pure TypeScript: event types in `shared/domain`, a pure reducer in `chat/application`; nothing calls it until C4. C2 adds one forward-only, single-transaction migration step per store, then rewires each adapter to the new tables behind the unchanged `ChatDatabase` / `ChatPersistence` ports. The adapters keep the new tables in step with what they write today (pending bubbles, `conversations`, `read_state`), so C3 and C4 start from truthful data.

**Tech Stack:** TypeScript, `node:sqlite` (`DatabaseSync`), IndexedDB (`fake-indexeddb` 6.2.5 under Vitest, real Chromium via `pnpm test:idb-browser`), Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-11-12-client-first-migration-design.md` (read §2, §4, §7, §8 before any task). Target tables: Notion "Chat Onboard — Client-First Design" §2 and §10.

## Global Constraints

- Never write a connection string, credential or DSN anywhere (code, docs, commits, PR bodies, chat). Name env vars only (`$CHAT_PG`). When printing `backend/scripts/e2e.sh`, filter out its connection string.
- No Postgres or Redis changes. Don't edit `backend/migrations/001_init.sql` and don't run DDL. No Go code in this plan.
- D1: `conv_id` is an INTEGER / JS Number. D2: every `*_seq` is a JS Number. No BigInt, no string-encoded sequences.
- D6: no second sync engine. Nothing in this plan edits `frontend/src/chat/application/engine.ts`.
- D7: `conv_state` (SQLite) and `convs` (IndexedDB) stay and remain the cursor the engine uses. `sync_cursors` / `syncCursors` and `user_sync_cursor` / `userSyncCursor` are created empty and stay empty.
- D8: no media or E2EE changes. The sealed columns and `frontend/src/db/adapters/crypto/aad.ts` don't change. A migrated ciphertext must still open with the AAD it was sealed with.
- Migrations only go forward, each in one transaction. A failure leaves the old schema and every old row intact.
- Deterministic acked id: `local_id = 'm:' ‖ conv_id ‖ ':' ‖ message_seq` (for example `m:1:5`). A pending bubble's `local_id` is its `client_msg_id`.
- `conversations.kind` and `conversations.title` are nullable on the client (spec §4.4).
- No SQL foreign keys in C2. The design page's FKs are logical. `appendPage` writes messages before their conversation row, and `PRAGMA foreign_keys = ON` is already set.
- C2 changes no behaviour. Every existing test must still pass. The only edits allowed to existing assertions are the version and table-list checks named in Task 4 and Task 5.
- Branches: run `git fetch origin` first. The stack starts at `docs/client-first-migration-spec`, which already contains the spec and this plan and was cut from `origin/main`. Each task gets one branch, based on the previous task's branch, and one stacked **draft** PR. Before creating PRs, run `gh pr list --head <branch>` for each branch and report what already exists.
- Frontend commands run from `frontend/`.

## Deviations from the spec (approve before execution)

1. **`ids.recentRequests` / `meta.recentRequests` are kept in C2, not deleted.** The spec says to delete the key after the backfill. But the engine's `knownRequest` reads `ids.recent`, and `RECENT_REQUESTS` exists because a request-to-message mapping has to outlive the ACK. Deleting it in C2 would change behaviour. So C2 backfills `messages.request_key` once and leaves the key in place. C3 switches the source and deletes the key.
2. **`client_outbox` keeps `body_enc`, `attachment_enc` and `media_id`** instead of one sealed `payload`. That keeps AAD `aad.outbox(op_id, conv_id)` unchanged (D8). C3 adds a payload encoding when it adds reaction commands.
3. **More existing test edits than spec §8 lists.** Besides `db.spec.ts:108`, these assert the old version or store list and must change: `tests/unit/db/db-schema-upgrade.test.ts` (`user_version` 3, table list) and `tests/contract/chat-persistence/schema.test.ts` ("creates the four stores").
4. **IndexedDB has no pending-bubble `(convId, createdAt)` index in v2.** IndexedDB can't express `WHERE message_seq IS NULL`, and nothing reads that index before C3. C3 adds it with a version bump if it needs one.
5. **An IndexedDB pending bubble carries attachment metadata but no Blob.** The Blob stays only on its `clientOutbox` row, so it isn't stored twice. SQLite bubbles copy `attachment_enc` as-is.

## Review Focus

1. **A v3/v1 store holding two messages with the same `server_msg_id`.** The new UNIQUE index can't be built, so the migration fails and rolls back. The data must stay byte-for-byte intact, and the open must fail with the normal open error, never with a half-migrated store. (Tests: Task 4 `rolls back…`, Task 5 `rolls back…`.)
2. **An acked row and a pending bubble with the same `client_msg_id`.** This happens when the ACK append committed but the next outbox save didn't. `request_key` must land on the acked row. The bubble must disappear on the next save. (Task 4 and Task 5 tests.)
3. **Malformed `recentRequests`** (bad JSON or the wrong shape). The migration still succeeds and only skips the backfill. (Task 4 test.)
4. **An outbox row or message for a conversation that has no `conv_state` / `convs` row.** It still gets a `conversations` row with `last_msg_seq = 0`, so no later join loses it. (Task 4 and Task 5 tests.)
5. **Another tab holds the v1 database while a new tab upgrades.** The old connection's `versionchange` handler closes it and the upgrade goes ahead. If the old connection doesn't close, the open still fails with the existing "blocked" error. (Task 5 test.)

---

### Task 1: C0 contracts, decisions and baseline (#101, #102, #124)

**Branch:** `cf/c0-contracts` (based on `docs/client-first-migration-spec`)

**Files:**
- Create: `docs/client-first/contracts.md`

**Interfaces:**
- Produces: the doc that every later CF ticket and PR links to. The flag names in its §5 are the names Task 2 implements.

- [ ] **Step 1: Run the baseline** from `frontend/`: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm stress`. Record each command, pass/fail and test counts, plus `pnpm stress`'s reported throughput lines. If anything fails on a clean `origin/main`, stop and report it. Don't fix it in this task.

- [ ] **Step 2: Write `docs/client-first/contracts.md`** with these sections. Each item is a short table or list. Link the spec and the design page; don't copy them.
  1. **Decisions D1–D10.** Copy each one-line decision from spec §2 and keep its source column.
  2. **Identifiers.** One row each for `requestKey`, `clientMsgId`, `opId`, `serverMsgId`, `messageSeq`, `eventSeq`, `localId`, `userEventSeq`: who mints it, its scope, its uniqueness rule, and its JS type (Number for every seq, per D2). State `localId = 'm:<convId>:<messageSeq>'` for acked rows and `= clientMsgId` for pending ones.
  3. **ACK and cursor semantics.** ACK = committed PostgreSQL acceptance. DELIVERED is never inferred from a socket push. A cursor advances only through a fully applied interval, in the same local transaction as the data. Interim cursor = `conv_state.cursor` / `convs` (D7). Cutover bootstrap = spec §5.
  4. **Event envelope v1.** Fields `convId, eventSeq, eventId, type, actorUserId, actorDeviceId, opId, payloadVersion, createdAt, payload`. The types are `message_created`, `reaction_set`, `reaction_unset` and `read_updated`, each with one JSON example and the payload fields from Task 3. Then the projection rules from Task 3, Step 3.
  5. **Feature flags and compatibility.** Env var `DESKFLOW_CLIENT_FIRST`, a comma list of `outbox-send` (C3) and `event-replay` (C4), all off by default. Add a matrix of old/new client × current server × flag on/off, and state that C2's schema change is forward-only and safe with every flag off.
  6. **Reliability policy (#124).** Electron journal is fallback-only (D3). Give the send state machine (`LOCAL_QUEUED → SENT → SERVER_ACK`, `FAILED`), the user-facing status for each state, and a crash matrix: crash before the SQLite commit, after the commit and before SEND, after SEND and before ACK, and SQLite commit failing with the journal written.
  7. **Persistence path map.** For SEND, ACK, SYNC, read and reactions, the files and tests that own each path today (start from `frontend/src/chat/session-wiring.ts`, `application/engine.ts`, `application/persistence.ts`, `db/adapters/sqlite/database.ts`, `adapters/storage/indexeddb-store.ts`, `backend/internal/core/application/chat/sync.go`).
  8. **Baseline.** The Step 1 results, plus schema versions (SQLite `user_version` 3, IndexedDB `CHAT_DB_VERSION` 1).
  9. **Rollback.** Flags off. Schemas never downgrade.
  10. **Open questions.** Link spec §9; don't copy it.

- [ ] **Step 3: Verify the doc has no secrets.** Run `grep -nE '[a-z]+://[^ ]*@' docs/client-first/contracts.md`. Expected: no output.

- [ ] **Step 4: Commit**

```bash
git add docs/client-first/contracts.md
git commit -m "docs(client-first): lock C0 contracts, event envelope, flags and baseline"
```

---

### Task 2: C0 feature flags (#102)

**Branch:** `cf/c0-flags` (based on `cf/c0-contracts`)

**Files:**
- Create: `frontend/src/shared/client-first-flags.ts`
- Test: `frontend/tests/unit/chat/client-first-flags.test.ts`

**Interfaces:**
- Produces:
  - `interface ClientFirstFlags { outboxSendPath: boolean; eventReplay: boolean }`
  - `const CLIENT_FIRST_OFF: Readonly<ClientFirstFlags>` (all false)
  - `function parseClientFirstFlags(raw: string | undefined): ClientFirstFlags`
  - C3 and C4 wire these in. Nothing reads them in this plan.

- [ ] **Step 1: Write the failing tests**

```ts
it('is all off when unset or empty', () => {
  expect(parseClientFirstFlags(undefined)).toEqual({ outboxSendPath: false, eventReplay: false });
  expect(parseClientFirstFlags('')).toEqual(CLIENT_FIRST_OFF);
});
it('reads the comma list, trimming spaces and ignoring case', () => {
  expect(parseClientFirstFlags(' Outbox-Send , event-replay ')).toEqual({ outboxSendPath: true, eventReplay: true });
});
it('ignores unknown names instead of failing', () => {
  expect(parseClientFirstFlags('event-replay,warp-drive')).toEqual({ outboxSendPath: false, eventReplay: true });
});
it('never hands out the shared default', () => {
  const flags = parseClientFirstFlags(undefined);
  flags.eventReplay = true;
  expect(CLIENT_FIRST_OFF.eventReplay).toBe(false);
});
```

- [ ] **Step 2: Run** `pnpm vitest run tests/unit/chat/client-first-flags.test.ts`. Expected: FAIL (module not found).

- [ ] **Step 3: Implement** `frontend/src/shared/client-first-flags.ts`. It's a plain module with no zod, because the renderer may import it (see the header of `shared/limits.ts`). Freeze `CLIENT_FIRST_OFF`.

- [ ] **Step 4: Run** the test, then `pnpm typecheck && pnpm lint`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/shared/client-first-flags.ts frontend/tests/unit/chat/client-first-flags.test.ts
git commit -m "feat(chat): add client-first feature flags, all off by default"
```

---

### Task 3: C1 shared event domain and versioned projection (#108)

**Branch:** `cf/c1-domain` (based on `cf/c0-flags`)

**Files:**
- Create: `frontend/src/shared/domain/chat-events.ts`
- Create: `frontend/src/chat/application/projection.ts`
- Test: `frontend/tests/unit/chat/projection.test.ts`

**Interfaces:**
- Consumes: `StoredAttachment` from `@shared/domain/chat-domain`.
- Produces (in `chat-events.ts`, types only plus one helper):

```ts
export const EVENT_PAYLOAD_VERSION = 1;
export const ackedLocalId = (convId: number, messageSeq: number): string => `m:${convId}:${messageSeq}`;

interface EnvelopeBase {
  convId: number; eventSeq: number; eventId: string;
  actorUserId: string; actorDeviceId: string | null; opId: string | null;
  payloadVersion: number; createdAt: number;
}
export type SyncEvent = EnvelopeBase & (
  | { type: 'message_created'; payload: { messageSeq: number; serverMsgId: string; senderUserId: string; senderDeviceId: string | null; clientMsgId: string | null; body: string; createdAt: number; attachment?: StoredAttachment } }
  | { type: 'reaction_set' | 'reaction_unset'; payload: { messageSeq: number; userId: string; reactKey: string; revision: number } }
  | { type: 'read_updated'; payload: { userId: string; lastReadSeq: number } }
);

export interface LocalMessage {
  localId: string; convId: number; messageSeq: number | null; serverMsgId: string | null;
  senderUserId: string; senderDeviceId: string | null; clientMsgId: string | null; requestKey: string | null;
  body: string; attachment?: StoredAttachment; state: 'pending' | 'acked'; createdAt: number;
}
export interface LocalReaction { convId: number; messageSeq: number; userId: string; reactKey: string; revision: number }
```

- Produces (in `projection.ts`):

```ts
export interface ConvProjection {
  convId: number;
  lastEventSeq: number;
  lastMsgSeq: number;
  messages: Map<string, LocalMessage>;      // by localId
  reactions: Map<string, LocalReaction>;    // by reactionKey(r)
  readState: Map<string, number>;           // userId -> lastReadSeq
}
export const reactionKey = (r: Pick<LocalReaction, 'convId' | 'messageSeq' | 'userId' | 'reactKey'>): string;
export type ProjectionStop =
  | { reason: 'gap'; expected: number; got: number }
  | { reason: 'unsupported'; eventSeq: number; type: string; payloadVersion: number }
  | { reason: 'wrong_conv'; eventSeq: number; convId: number };
export function applyEvents(state: ConvProjection, events: readonly SyncEvent[]): { state: ConvProjection; applied: number; stopped?: ProjectionStop };
```

`applyEvents` is pure. It returns a new `ConvProjection` (Maps copied) and never mutates its input. C4 turns the result into one local transaction.

- [ ] **Step 1: Write the failing tests** in `projection.test.ts`. Build events with a local `ev(eventSeq, type, payload)` helper that defaults `convId: 1, payloadVersion: 1, actorDeviceId: null, opId: null`.

```ts
it('creates an acked message with the deterministic local id and advances both seqs', () => {
  const r = applyEvents(empty(1), [ev(1, 'message_created', msg(1, 's1'))]);
  expect(r.applied).toBe(1);
  expect(r.state.messages.get('m:1:1')).toMatchObject({ messageSeq: 1, serverMsgId: 's1', state: 'acked' });
  expect(r.state).toMatchObject({ lastEventSeq: 1, lastMsgSeq: 1 });
});
it('skips an already-applied eventSeq without changing state', () => {
  const once = applyEvents(empty(1), [ev(1, 'message_created', msg(1, 's1'))]).state;
  const twice = applyEvents(once, [ev(1, 'message_created', msg(1, 's1'))]);
  expect(twice.applied).toBe(0);
  expect(twice.state.messages.size).toBe(1);
});
it('sorts a batch by eventSeq before applying', () => {
  const r = applyEvents(empty(1), [ev(2, 'message_created', msg(2, 's2')), ev(1, 'message_created', msg(1, 's1'))]);
  expect(r.state.lastEventSeq).toBe(2);
});
it('reconciles the echo of my own send into the pending bubble: one bubble, same local id', () => {
  const s = withPending(empty(1), { localId: 'c7', clientMsgId: 'c7', senderUserId: 'alice' });
  const r = applyEvents(s, [ev(1, 'message_created', { ...msg(1, 's1'), senderUserId: 'alice', clientMsgId: 'c7' })]);
  expect([...r.state.messages.keys()]).toEqual(['c7']);
  expect(r.state.messages.get('c7')).toMatchObject({ state: 'acked', messageSeq: 1, serverMsgId: 's1' });
});
it('does not create a second row for a known serverMsgId', () => {
  const s = applyEvents(empty(1), [ev(1, 'message_created', msg(1, 's1'))]).state;
  const r = applyEvents(s, [ev(2, 'message_created', msg(1, 's1'))]);
  expect(r.state.messages.size).toBe(1);
  expect(r.state.lastEventSeq).toBe(2);
});
it('stores a reaction whose message is not cached and advances the cursor (D9)', () => {
  const r = applyEvents(empty(1), [ev(1, 'reaction_set', { messageSeq: 40, userId: 'bob', reactKey: 'like', revision: 1 })]);
  expect([...r.state.reactions.values()]).toEqual([{ convId: 1, messageSeq: 40, userId: 'bob', reactKey: 'like', revision: 1 }]);
  expect(r.state.lastEventSeq).toBe(1);
});
it('treats set and unset as desired state, never a toggle (D10)', () => {
  const set = ev(1, 'reaction_set', { messageSeq: 1, userId: 'bob', reactKey: 'like', revision: 1 });
  const unset = ev(2, 'reaction_unset', { messageSeq: 1, userId: 'bob', reactKey: 'like', revision: 2 });
  const again = ev(3, 'reaction_set', { messageSeq: 1, userId: 'bob', reactKey: 'like', revision: 3 });
  expect(applyEvents(empty(1), [set, { ...set, eventSeq: 2 }]).state.reactions.size).toBe(1);
  expect(applyEvents(empty(1), [set, unset]).state.reactions.size).toBe(0);
  expect(applyEvents(empty(1), [set, unset, again]).state.reactions.size).toBe(1);
});
it('ignores a reaction_set with a lower revision than the stored one, but still advances', () => {
  const r = applyEvents(empty(1), [
    ev(1, 'reaction_set', { messageSeq: 1, userId: 'bob', reactKey: 'like', revision: 5 }),
    ev(2, 'reaction_set', { messageSeq: 1, userId: 'bob', reactKey: 'like', revision: 4 }),
  ]);
  expect([...r.state.reactions.values()][0]!.revision).toBe(5);
  expect(r.state.lastEventSeq).toBe(2);
});
it('keeps the highest read position per user', () => {
  const r = applyEvents(empty(1), [ev(1, 'read_updated', { userId: 'bob', lastReadSeq: 9 }), ev(2, 'read_updated', { userId: 'bob', lastReadSeq: 4 })]);
  expect(r.state.readState.get('bob')).toBe(9);
});
it('stops at a gap and does not advance past it', () => {
  const r = applyEvents(empty(1), [ev(1, 'message_created', msg(1, 's1')), ev(3, 'message_created', msg(3, 's3'))]);
  expect(r.applied).toBe(1);
  expect(r.state.lastEventSeq).toBe(1);
  expect(r.stopped).toEqual({ reason: 'gap', expected: 2, got: 3 });
});
it('stops at an unknown payload version or type without advancing', () => {
  const r = applyEvents(empty(1), [{ ...ev(1, 'read_updated', { userId: 'bob', lastReadSeq: 1 }), payloadVersion: 2 }]);
  expect(r).toMatchObject({ applied: 0, stopped: { reason: 'unsupported', eventSeq: 1, payloadVersion: 2 } });
  expect(r.state.lastEventSeq).toBe(0);
});
it('refuses an event for another conversation', () => {
  expect(applyEvents(empty(1), [{ ...ev(1, 'read_updated', { userId: 'b', lastReadSeq: 1 }), convId: 2 }]).stopped).toEqual({ reason: 'wrong_conv', eventSeq: 1, convId: 2 });
});
it('does not mutate its input', () => {
  const s = empty(1);
  applyEvents(s, [ev(1, 'message_created', msg(1, 's1'))]);
  expect(s.messages.size).toBe(0);
  expect(s.lastEventSeq).toBe(0);
});
```

- [ ] **Step 2: Run** `pnpm vitest run tests/unit/chat/projection.test.ts`. Expected: FAIL (modules not found).

- [ ] **Step 3: Implement both files.** The rules, applied per event in `eventSeq` order:
  - `convId !== state.convId` → stop `wrong_conv`.
  - `eventSeq <= lastEventSeq` → skip (not counted in `applied`).
  - `eventSeq > lastEventSeq + 1` → stop `gap`.
  - `payloadVersion !== EVENT_PAYLOAD_VERSION`, or a `type` outside the union (check at runtime: the wire may send anything) → stop `unsupported`.
  - `message_created`:
    - If a row has the same `serverMsgId`, or the same `(convId, messageSeq)`, change nothing.
    - Otherwise, if a `pending` row has the same `clientMsgId` and `senderUserId`, update that row in place: set `messageSeq`, `serverMsgId`, `state: 'acked'`, the server's `createdAt`, `senderDeviceId`, and keep its `localId` and `requestKey`.
    - Otherwise insert under `ackedLocalId`.
    - Set `lastMsgSeq = max(lastMsgSeq, messageSeq)`.
  - `reaction_set`: upsert when there's no row or `revision >= stored`. `reaction_unset`: delete. Neither checks whether the message exists.
  - `read_updated`: `max(existing ?? 0, lastReadSeq)`.
  - Every event that is applied or ignored as a no-op sets `lastEventSeq = eventSeq` and counts in `applied`.

- [ ] **Step 4: Run** the test, then `pnpm typecheck && pnpm lint && pnpm vitest run tests/unit/extraction/architecture-boundaries.test.ts`. Expected: PASS. Shared domain imports nothing from `chat/`.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/shared/domain/chat-events.ts frontend/src/chat/application/projection.ts frontend/tests/unit/chat/projection.test.ts
git commit -m "feat(chat): versioned sync event envelope and idempotent projection"
```

---

### Task 4: C2 Electron SQLite v3 → v4 (#109)

**Branch:** `cf/c2-sqlite-v4` (based on `cf/c1-domain`)

**Files:**
- Modify: `frontend/src/db/adapters/sqlite/schema.ts` (`SCHEMA_VERSION = 4`, `applySchema(db, user)`, the v4 block)
- Modify: `frontend/src/db/adapters/sqlite/database.ts` (`openChatDatabase` takes `user`; all statements move to v4 names)
- Modify: `frontend/src/db/adapters/sqlite/queries.ts`, `frontend/src/db/adapters/sqlite/message-search.ts` (column renames, `state = 'acked'` filter)
- Modify: `frontend/src/db/runtime.ts:113` (pass `user: msg.user` to `openDatabase`)
- Modify, pass `user: 'alice'` (or the test's user) to every `openChatDatabase` call: `tests/unit/db/db-queries.test.ts`, `db-runtime.test.ts`, `db-drafts.test.ts`, `db-database.test.ts`, `tests/contract/chat-persistence/sqlite-backend.ts`
- Modify: `tests/unit/db/db-schema-upgrade.test.ts` (expect `user_version` 4 and the v4 table list)
- Modify: `frontend/tests/e2e/db.spec.ts:108` (`user_version` 4, and that row `existing encrypted history` has `state = 'acked'`)
- Test: `frontend/tests/unit/db/db-schema-v4.test.ts`

**Interfaces:**
- Consumes: `ackedLocalId` from `@shared/domain/chat-events` (Task 3), used for every acked insert in `database.ts`.
- Produces: `applySchema(db: DatabaseSync, user: string): void` and `openChatDatabase(opts: { file: string; key: Buffer; log: Logger; user: string }): ChatDatabase`. `ChatDatabase` itself doesn't change.

**v4 DDL (exact). Run it inside the existing `BEGIN IMMEDIATE`, after the `version < 3` block, in this order.**

```sql
CREATE TABLE conversations (conv_id INTEGER PRIMARY KEY, kind TEXT, title TEXT, last_msg_seq INTEGER NOT NULL, updated_at REAL);
CREATE TABLE messages_v4 (local_id TEXT PRIMARY KEY, conv_id INTEGER NOT NULL, message_seq INTEGER, server_msg_id TEXT,
  sender_user_id TEXT NOT NULL, sender_device_id TEXT, client_msg_id TEXT, request_key TEXT, body_enc BLOB NOT NULL,
  attachment_enc BLOB, media_id TEXT, state TEXT NOT NULL CHECK (state IN ('pending', 'acked')), created_at REAL NOT NULL) WITHOUT ROWID;
INSERT INTO messages_v4 (local_id, conv_id, message_seq, server_msg_id, sender_user_id, body_enc, attachment_enc, media_id, client_msg_id, state, created_at)
  SELECT 'm:' || conv_id || ':' || seq, conv_id, seq, server_msg_id, sender, body_enc, attachment_enc, media_id, client_msg_id, 'acked', ts FROM messages;
-- bound: :user
INSERT INTO messages_v4 (local_id, conv_id, sender_user_id, client_msg_id, body_enc, attachment_enc, media_id, state, created_at)
  SELECT client_msg_id, conv_id, :user, client_msg_id, body_enc, attachment_enc, media_id, 'pending', ts FROM outbox;
CREATE TABLE client_outbox (op_id TEXT PRIMARY KEY, conv_id INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('send', 'react_set', 'react_unset')),
  body_enc BLOB NOT NULL, attachment_enc BLOB, media_id TEXT, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at REAL, position INTEGER NOT NULL, ts REAL NOT NULL);
INSERT INTO client_outbox (op_id, conv_id, kind, body_enc, attachment_enc, media_id, state, position, ts)
  SELECT client_msg_id, conv_id, 'send', body_enc, attachment_enc, media_id, state, position, ts FROM outbox;
DROP TABLE outbox;
DROP TABLE messages;
ALTER TABLE messages_v4 RENAME TO messages;
INSERT INTO conversations (conv_id, last_msg_seq, updated_at)
  SELECT c.conv_id, c.last_seq, (SELECT MAX(created_at) FROM messages m WHERE m.conv_id = c.conv_id AND m.state = 'acked') FROM conv_state c;
INSERT OR IGNORE INTO conversations (conv_id, last_msg_seq, updated_at) SELECT DISTINCT conv_id, 0, NULL FROM messages;
CREATE TABLE read_state (conv_id INTEGER NOT NULL, user_id TEXT NOT NULL, last_read_seq INTEGER NOT NULL, PRIMARY KEY (conv_id, user_id)) WITHOUT ROWID;
-- bound: :user
INSERT INTO read_state (conv_id, user_id, last_read_seq) SELECT conv_id, :user, read_seq FROM conv_state;
CREATE TABLE conversation_members (conv_id INTEGER NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (conv_id, user_id)) WITHOUT ROWID;
CREATE TABLE message_reactions (conv_id INTEGER NOT NULL, message_seq INTEGER NOT NULL, user_id TEXT NOT NULL, react_key TEXT NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY (conv_id, message_seq, user_id, react_key)) WITHOUT ROWID;
CREATE TABLE sync_cursors (conv_id INTEGER PRIMARY KEY, last_event_seq INTEGER NOT NULL);
CREATE TABLE user_sync_cursor (user_id TEXT PRIMARY KEY, last_user_event_seq INTEGER NOT NULL);
-- request_key backfill runs here (see Step 3)
CREATE INDEX conversations_updated ON conversations (updated_at DESC);
CREATE UNIQUE INDEX messages_conv_seq ON messages (conv_id, message_seq) WHERE message_seq IS NOT NULL;
CREATE UNIQUE INDEX messages_server_id ON messages (server_msg_id) WHERE server_msg_id IS NOT NULL;
CREATE UNIQUE INDEX messages_sender_client ON messages (sender_user_id, sender_device_id, client_msg_id) WHERE sender_device_id IS NOT NULL AND client_msg_id IS NOT NULL;
CREATE UNIQUE INDEX messages_request_key ON messages (request_key) WHERE request_key IS NOT NULL;
CREATE INDEX messages_pending ON messages (conv_id, created_at) WHERE message_seq IS NULL;
CREATE INDEX messages_media ON messages (media_id) WHERE media_id IS NOT NULL;
CREATE INDEX messages_search_order ON messages (created_at DESC, conv_id DESC, message_seq DESC);
CREATE INDEX client_outbox_due ON client_outbox (state, next_retry_at);
```

`conv_state`, `ids` and `drafts` are untouched.

- [ ] **Step 1: Write the failing tests** in `db-schema-v4.test.ts`. The fixture is a literal v3 schema: the `V2` string from `db-schema-upgrade.test.ts` without the two draft tables, with `PRAGMA user_version = 3`. Seed it the same way: acked `(1,1,'s1','alice',ts 100)`, outbox `c2` in conv 1 at ts 101, `recentRequests = [['rk-1','c2']]`, `lastClientId 42`, canary. Open it with `openChatDatabase({ file, key, log, user: 'alice' })`. Use a `dump(raw)` helper that returns every row of every table, ordered by primary key, for the equality checks.

```ts
it('maps every v3 row to v4 and keeps the ciphertexts openable', () => { /* open once, close, then raw: */
  expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 4 });
  expect(tables(raw)).toEqual(['client_outbox', 'conv_state', 'conversation_members', 'conversations', 'drafts', 'ids', 'message_reactions', 'messages', 'read_state', 'sync_cursors', 'user_sync_cursor']);
  const acked = raw.prepare("SELECT * FROM messages WHERE local_id = 'm:1:1'").get();
  expect(acked).toMatchObject({ conv_id: 1, message_seq: 1, server_msg_id: 's1', sender_user_id: 'alice', sender_device_id: null, state: 'acked', created_at: 100 });
  expect(open(key, acked.body_enc, aad.message({ convId: 1, seq: 1, sender: 'alice', ts: 100, serverMsgId: 's1' }))).toBe('history secret');
  expect(raw.prepare("SELECT * FROM messages WHERE local_id = 'c2'").get()).toMatchObject({ message_seq: null, server_msg_id: null, sender_user_id: 'alice', client_msg_id: 'c2', request_key: 'rk-1', state: 'pending', created_at: 101 });
  expect(raw.prepare('SELECT op_id, conv_id, kind, state, attempts, next_retry_at, position, ts FROM client_outbox').all()).toEqual([{ op_id: 'c2', conv_id: 1, kind: 'send', state: 'pending', attempts: 0, next_retry_at: null, position: 0, ts: 101 }]);
  expect(raw.prepare('SELECT * FROM conversations').all()).toEqual([{ conv_id: 1, kind: null, title: null, last_msg_seq: 1, updated_at: 100 }]);
  expect(raw.prepare('SELECT * FROM read_state').all()).toEqual([{ conv_id: 1, user_id: 'alice', last_read_seq: 0 }]);
  expect(raw.prepare('SELECT * FROM conv_state').all()).toEqual([{ conv_id: 1, cursor: 1, last_seq: 1, read_seq: 0 }]);
  expect(raw.prepare("SELECT v FROM ids WHERE k = 'recentRequests'").get()).toEqual({ v: JSON.stringify([['rk-1', 'c2']]) });
  for (const t of ['conversation_members', 'message_reactions', 'sync_cursors', 'user_sync_cursor']) expect(count(raw, t)).toBe(0);
  expect(indexes(raw)).toEqual(['client_outbox_due', 'conversations_updated', 'messages_conv_seq', 'messages_media', 'messages_pending', 'messages_request_key', 'messages_search_order', 'messages_sender_client', 'messages_server_id']);
});
it('builds the same v4 database from a fresh file', () => { /* empty file → user_version 4, same tables and indexes, every table empty */ });
it('changes nothing when opened again', () => { /* open, close, d1 = dump; open, close, expect(dump).toEqual(d1) */ });
it('serves the same port data after the upgrade', () => {
  expect(db.load()).toEqual({ convs: [{ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 }], outbox: [{ clientMsgId: 'c2', convId: 1, body: 'queued secret', ts: 101, state: 'pending' }], lastClientId: 42, recentRequests: [['rk-1', 'c2']] });
  expect(db.messages('alice', { convId: 1, limit: 10 }).messages.map((m) => [m.seq, m.body, m.state])).toEqual([[1, 'history secret', 'sent'], [null, 'queued secret', 'pending']]);
  expect(db.conversations().items[0]).toMatchObject({ convId: 1, preview: 'history secret' });
  expect((await db.search('history')).hits).toHaveLength(1);
});
it('writes acked rows under the deterministic id and keeps pending bubbles in step with the outbox', () => {
  db.appendPage({ convId: 1, messages: [{ convId: 1, seq: 2, serverMsgId: 's2', sender: 'alice', body: 'acked c2', ts: 102, clientMsgId: 'c2' }], meta: { convId: 1, cursor: 2, lastSeq: 2, readSeq: 2 } });
  expect(localIds(raw)).toEqual(['c2', 'm:1:1', 'm:1:2']);
  expect(raw.prepare('SELECT * FROM conversations').get()).toMatchObject({ last_msg_seq: 2, updated_at: 102 });
  expect(raw.prepare('SELECT last_read_seq FROM read_state').get()).toEqual({ last_read_seq: 2 });
  db.saveState({ convs: [{ convId: 1, cursor: 2, lastSeq: 2, readSeq: 2 }], outbox: [], lastClientId: 42, recentRequests: [['rk-1', 'c2']] });
  expect(localIds(raw)).toEqual(['m:1:1', 'm:1:2']);
  expect(count(raw, 'client_outbox')).toBe(0);
});
it('rolls back everything when the migration fails halfway (duplicate server_msg_id)', () => {
  /* seed a second v3 message (1,2,'s1',…); d0 = dump(raw) */
  expect(f.open).toThrow();
  expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 3 });
  expect(dump(raw)).toEqual(d0); // same tables, same rows, no messages_v4
});
it('puts request_key on the acked row when an acked row and a pending bubble share a client_msg_id', () => { /* v3 message with client_msg_id 'c2' plus outbox c2 → request_key on 'm:1:…', bubble has NULL */ });
it('skips the request_key backfill when recentRequests is malformed', () => { /* ids.recentRequests = '{oops' → upgrade succeeds, every request_key NULL */ });
it('creates a conversations row for an outbox-only conversation', () => { /* outbox row in conv 9, no conv_state row → conversations (9, null, null, 0, null) */ });
```

- [ ] **Step 2: Run** `pnpm vitest run tests/unit/db/db-schema-v4.test.ts`. Expected: FAIL (`user_version` is 3).

- [ ] **Step 3: Implement the v4 block in `schema.ts`.** Run the DDL above in order, binding `:user` with `db.prepare(...).run({ user })` for the two statements that need it.
  - **The `request_key` backfill**, between the empty tables and the indexes: read `ids.recentRequests`. If its JSON doesn't parse into an array of string pairs, skip the backfill. Otherwise, for each `[key, clientMsgId]`, run `UPDATE messages SET request_key = ? WHERE local_id = (SELECT local_id FROM messages WHERE client_msg_id = ? ORDER BY state = 'acked' DESC, local_id LIMIT 1)`.
  - Leave the `ids` row in place (deviation 1).
  - A thrown error propagates to the existing `ROLLBACK`.

- [ ] **Step 4: Move the adapter to v4 names.**
  - **`database.ts`:**
    - **Acked inserts.** `insertMessage` becomes `INSERT OR IGNORE INTO messages (local_id, conv_id, message_seq, server_msg_id, sender_user_id, body_enc, created_at, attachment_enc, media_id, client_msg_id, state) VALUES (…, 'acked')` with `local_id = ackedLocalId(m.convId, m.seq)`. The AAD stays `aad.message(m)`.
    - **`putConv`.** Besides `conv_state`, it upserts `conversations (conv_id, last_msg_seq = max(existing, lastSeq), updated_at = MAX(created_at) of acked rows)` and `read_state (conv_id, user, readSeq)`.
    - **`writeState`.** It runs `DELETE FROM client_outbox` and `DELETE FROM messages WHERE state = 'pending'`. Then, for each outbox entry, it inserts the `client_outbox` row (`op_id = clientMsgId`, `kind 'send'`) and its pending bubble (`local_id = client_msg_id = clientMsgId`, `sender_user_id = user`, `created_at = ts`). Both carry the same `seal(…, aad.outbox(...))` and `aad.outboxAttachment(...)` ciphertexts, and the bubble's conversation gets the same conversation upsert as `putConv`. `ids` is written exactly as today.
    - **Reads.** Selects read `client_outbox` instead of `outbox`. Any read from `messages` filters `state = 'acked'` and uses `message_seq` / `sender_user_id` / `created_at`. That covers `verifyCanary`, `selectMessageMedia` and `selectOutboxMedia`.
  - **`queries.ts` and `message-search.ts`:** the same renames and `state = 'acked'` filter. The search keyset becomes `(created_at, conv_id, message_seq) < (?, ?, ?)`.
  - **Mapping back to rows.** Map v4 columns back to the existing row interfaces (`seq`, `sender`, `ts`), so the domain mapping code below them doesn't change.

- [ ] **Step 5: Update the existing assertions.** In `db-schema-upgrade.test.ts`, expect `user_version` 4 and the v4 table list from Step 1. In `tests/e2e/db.spec.ts:108`, expect `{ user_version: 4 }`, and add `expect(upgraded.prepare("SELECT state FROM messages WHERE local_id = 'm:1:1'").get()).toEqual({ state: 'acked' })`. That fixture's first message is conv 1, seq 1. Confirm it before relying on it. Add `user` to every `openChatDatabase` call listed under Files.

- [ ] **Step 6: Run** `pnpm vitest run tests/unit/db tests/contract/chat-persistence`, then `pnpm typecheck && pnpm lint && pnpm test`. Expected: all PASS. Then `pnpm e2e -- tests/e2e/db.spec.ts`. Expected: PASS (it packages Electron, so allow several minutes).

- [ ] **Step 7: Commit**

```bash
git add frontend/src/db frontend/tests/unit/db frontend/tests/contract/chat-persistence/sqlite-backend.ts frontend/tests/e2e/db.spec.ts
git commit -m "feat(db): migrate Electron SQLite v3 to v4 client-first tables"
```

---

### Task 5: C2 Chrome IndexedDB v1 → v2 (#110)

**Branch:** `cf/c2-idb-v2` (based on `cf/c2-sqlite-v4`)

**Files:**
- Modify: `frontend/src/chat/adapters/storage/indexeddb-schema.ts` (`CHAT_DB_VERSION = 2`, row types, `upgradeChatDb` signature and v2 step)
- Modify: `frontend/src/chat/adapters/storage/indexeddb-store.ts` (deps gain `user`; reads and writes move to the v2 stores)
- Modify: `frontend/src/chat/browser-runtime.ts:241` (pass `user: h.user`)
- Modify: `tests/contract/chat-persistence/schema.test.ts` (open with the new signature, expect the v2 store list), `indexeddb-backend.ts`, `indexeddb-only.test.ts`, `tests/browser/idb-conformance/main.ts` (pass `user`)
- Create: `frontend/tests/contract/chat-persistence/idb-upgrade-cases.ts` (framework-free, so it runs under Vitest and in real Chromium)
- Test: `frontend/tests/contract/chat-persistence/idb-upgrade.test.ts` (runs `IDB_UPGRADE_CASES` on `fake-indexeddb`). Also append the same cases in `tests/browser/idb-conformance/main.ts`.

**Interfaces:**
- Consumes: `ackedLocalId` (Task 3).
- Produces:

```ts
export const CHAT_DB_VERSION = 2;
export function upgradeChatDb(db: IDBDatabase, tx: IDBTransaction, oldVersion: number, user: string): void;
export interface MessageRow {           // store 'messages', keyPath 'localId'
  localId: string; convId: number; messageSeq?: number; serverMsgId?: string;
  senderUserId: string; senderDeviceId?: string; clientMsgId?: string; requestKey?: string;
  body: string; attachment?: StoredAttachment | { name: string; size: number; mime: string; mediaId?: string };
  state: 'pending' | 'acked'; createdAt: number;
}
export interface ClientOutboxRow extends Omit<OutboxRow, 'clientMsgId'> { opId: string; kind: 'send'; attempts: number; nextRetryAt?: number }
export interface ConversationRow { convId: number; kind?: 'direct' | 'group'; title?: string; lastMsgSeq: number; updatedAt?: number }
export interface ReadStateRow { convId: number; userId: string; lastReadSeq: number }
// IndexedDbStoreDeps gains: user: string
```

Optional fields are left **absent**, never set to `null`. IndexedDB leaves a record out of an index when its key is missing, and that's what makes the unique indexes partial.

**v2 layout (exact):**

| Store | keyPath | Indexes |
|---|---|---|
| `messages` | `localId` | `convSeq` `['convId','messageSeq']` unique · `serverMsgId` unique · `senderClient` `['senderUserId','senderDeviceId','clientMsgId']` unique · `requestKey` unique · `mediaId`: none (SQLite only) |
| `clientOutbox` | `opId` | `due` `['state','nextRetryAt']` |
| `conversations` | `convId` | `updatedAt` |
| `conversationMembers` | `['convId','userId']` | — |
| `messageReactions` | `['convId','messageSeq','userId','reactKey']` | — |
| `readState` | `['convId','userId']` | — |
| `syncCursors` | `convId` | — |
| `userSyncCursor` | `userId` | — |
| `convs`, `meta` | unchanged | — |

- [ ] **Step 1: Write the failing cases** in `idb-upgrade-cases.ts`. Export `IDB_UPGRADE_CASES: { name: string; run(idb: IDBFactory, keyRange: typeof IDBKeyRange, check: Check): Promise<void> }[]` and a `seedV1(idb, name, rows)` helper. `seedV1` opens at version 1 and creates the four v1 stores itself, as a literal copy of today's `oldVersion < 1` block, so it doesn't depend on the code under test. Seed: message `{convId:1, seq:1, serverMsgId:'s1', sender:'alice', body:'history', ts:100}`, convs `{convId:1, cursor:1, lastSeq:1, readSeq:0}`, outbox `c2` (conv 1, ts 101, position 0, with an attachment Blob), meta `recentRequests [['rk-1','c2']]` and `lastClientId 42`. Cases:
  - **`maps every v1 row to v2`:** check the store names, then each row:
    - `messages`: `m:1:1` → `{ messageSeq: 1, senderUserId: 'alice', createdAt: 100, state: 'acked' }`, with no `seq`, `sender` or `ts` keys.
    - Pending bubble `c2` → `{ clientMsgId: 'c2', requestKey: 'rk-1', state: 'pending', createdAt: 101 }`, with no `messageSeq` and an attachment that has no `blob`.
    - `clientOutbox` → `{ opId: 'c2', kind: 'send', attempts: 0, position: 0 }` with the Blob kept.
    - `conversations` → `{ convId: 1, lastMsgSeq: 1, updatedAt: 100 }` with no `kind`.
    - `readState` → `{ convId: 1, userId: 'alice', lastReadSeq: 0 }`.
    - `convs` and `meta` are unchanged. The other four new stores are empty.
  - **`serves the same port data after the upgrade`:** `openIndexedDbStore({ …, user: 'alice' })`.
    - `load()` returns the same `convs`, `outbox` (clientMsgId `c2`) and `ids` (`last 42`, `recent [['rk-1','c2']]`) as before the upgrade.
    - `readHistory(1, { limit: 10 })` returns seq 1 `history`.
    - `append` of seq 2 adds `m:1:2`. A `save` with an empty outbox removes bubble `c2` and its `clientOutbox` row.
  - **`changes nothing when opened again`:** dump every store after the first open and after a second open. The dumps are equal.
  - **`rolls back everything when the upgrade fails halfway`:** seed a second v1 message `{convId:1, seq:2, serverMsgId:'s1', …}`. Opening the store rejects. Re-opening raw at version 1 shows the four v1 stores with every row unchanged.
  - **`puts requestKey on the acked row when it shares a clientMsgId with a pending bubble`:** the same rule as SQLite.
  - **`creates a conversations row for an outbox-only conversation`:** an outbox row in conv 9 with no `convs` row gives `conversations {convId: 9, lastMsgSeq: 0}`.
  - **`partial unique indexes`:** in a v2 database:
    - Two `messages` rows with no `serverMsgId` both commit. Two with the same `serverMsgId` fail with `ConstraintError`.
    - The same holds for `requestKey`.
    - Two rows with the same `senderUserId` and `clientMsgId` but no `senderDeviceId` both commit. With the same `senderDeviceId`, the second one fails.
  - **`an old tab closes and the upgrade proceeds`:** hold a raw v1 connection whose `onversionchange` calls `close()`. Opening the store succeeds at version 2.

- [ ] **Step 2: Write `idb-upgrade.test.ts`.** It runs each case on a fresh `new IDBFactory()` from `fake-indexeddb`, with a `Check` built on `expect`. Run `pnpm vitest run tests/contract/chat-persistence/idb-upgrade.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement `upgradeChatDb` v2.** Call it from `openDb` as `upgradeChatDb(request.result, request.transaction!, event.oldVersion, user)`. Keep the existing `oldVersion < 1` block. For `oldVersion < 2`:
  1. Rename `tx.objectStore('messages').name = 'messages_v1'`. Do the same for `outbox`, to `outbox_v1`.
  2. Create every v2 store and index from the table above.
  3. Read with **callback-chained** requests (no `await`: a resolved promise can let the versionchange transaction auto-commit). Read `messages_v1.getAll()`, `outbox_v1.getAll()`, `convs.getAll()` and `meta.get('recentRequests')`.
  4. In the last callback, `add()` every mapped row. Use `add`, not `put`, so a uniqueness clash raises `ConstraintError`, which aborts the whole upgrade. Order: acked messages, then pending bubbles, then `clientOutbox`, then `conversations` (from `convs`, plus `lastMsgSeq: 0` for conversations seen only in messages or the outbox), then `readState`.
  5. Apply `requestKey` with the SQLite rule (prefer the acked row) before adding.
  6. Delete `messages_v1` and `outbox_v1`.

  A malformed `recentRequests` value skips the backfill.

- [ ] **Step 4: Move `indexeddb-store.ts` to v2.**
  - **`readAll`.** It reads `clientOutbox` and maps `opId` → `clientMsgId`.
  - **`appendPage`.** It writes `MessageRow` with `localId = ackedLocalId(convId, seq)` and `state: 'acked'`. It keeps the existing swallow-`ConstraintError` handling (first write wins), and also puts `conversations` and `readState` for `user`. The transaction's store list grows to match.
  - **`savePage`.**
    1. Read `clientOutbox.getAllKeys()`, then delete those keys from `messages`. Pending bubble keys are client message ids, so they never clash with `m:` ids.
    2. Clear and refill `clientOutbox`.
    3. Put one pending bubble per entry (no Blob), plus its `conversations` row if it's missing.
    4. Write `meta` as today.
  - **`readPage`.** It walks index `convSeq` with `keyRange.bound([convId, 1], [convId, top])`, `'prev'`, and maps `MessageRow` → `StoredMessage` (`seq`, `sender`, `ts`; drop `localId` and `state`).
  - **Callers.** Pass `user` everywhere `IndexedDbStoreDeps` is built.

- [ ] **Step 5: Update the existing schema test.** In `schema.test.ts`, open with `upgradeChatDb(req.result, req.transaction!, e.oldVersion, 'alice')`. Rename "creates the four stores" to "creates the v2 stores". Expect the 11 sorted names, `messages.keyPath === 'localId'` and `clientOutbox.keyPath === 'opId'`. "orders messages numerically by seq" now puts rows with `localId` and `messageSeq` and reads through index `convSeq`.

- [ ] **Step 6: Run the tests.**
  1. `pnpm vitest run tests/contract/chat-persistence`, then `pnpm typecheck && pnpm lint && pnpm test`. Expected: PASS.
  2. `pnpm test:idb-browser`. Expected: PASS, including the `IDB_UPGRADE_CASES` in real Chromium.
  3. `pnpm e2e:quick -- tests/e2e/web` to cover the web multi-tab lock and send paths. This needs `pnpm web:build` first. Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add frontend/src/chat/adapters/storage frontend/src/chat/browser-runtime.ts frontend/tests/contract/chat-persistence frontend/tests/browser/idb-conformance/main.ts
git commit -m "feat(chat): migrate Chrome IndexedDB v1 to v2 client-first stores"
```

---

### After Task 5

- Run `gh pr list --head <branch>` for each of the five branches and report what exists. Then push and open one stacked draft PR per branch (skill `stacked-prs`), each based on the previous branch. The first is based on `docs/client-first-migration-spec`.
- Next, outside this plan: write `docs/superpowers/specs/2026-11-12-cf-dcr-batch.md` (spec §6) and ping Huy.
