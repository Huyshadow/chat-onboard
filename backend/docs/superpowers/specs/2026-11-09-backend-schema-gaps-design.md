# ZL-M9: backend schema gaps for Reaction Chat (design)

Date: 2026-11-09
Status: design approved in brainstorming, awaiting spec review
Source: Notion "Reaction Chat — Gap Tickets (ERD v1.1 → chat-onboard)", product rules in RC-2 (done 2026-11-06)

## 1. Goal

Close the data-model gap between the Reaction Chat ERD v1.1 and `backend/migrations/001_init.sql`, so the
E2 write-path tickets (ApplyReaction, protocol v4, fan-out) have the tables, keys and constraints they need.

Constraints:

- One new `-- ZL-M9` section appended to `001_init.sql`. No new migration system: the file is embedded
  (`migrations.SQL`) and executed in full by `store.Migrate` and by every test setup, so every statement
  must be safe to run any number of times, on a fresh database and on one holding pre-M9 data.
- Existing ids stay: bigint `conv_id`, text `user_id`, text device names.
- Seed users alice, bob, carol and conversations 1 and 2 keep working.

## 2. Scope

| Ticket | What lands in ZL-M9 |
|---|---|
| RC-26 users + devices | `users`, `devices`, backfill, identity FKs, auto-registration |
| RC-27 auth_sessions | `auth_sessions` table only (login endpoint is RC-27's code work) |
| RC-3 frame_assets | `reacts` catalogue (renamed) + seed + `chat reacts load` |
| RC-4 conversations | `conversations`, `conv_event_counter`, `group_full` trigger |
| RC-15 watermarks + member fields | `conv_members` role/joined_at/left_at/delivered_seq/read_seq, Postgres write-through |
| RC-5 message_reactions | `message_reactions`, `messages.reaction_revision` |
| RC-6 conversation_events | `observation_events` (renamed) + backfill + `message_created` from `Append` |
| RC-7 outbox re-key | outbox keyed `(conv_id, event_seq)` + lease columns + leased relay |

Out of scope: `conv_members.muted_until` and message edit (no ticket asks for them); ApplyReaction (RC-9),
protocol v4 (RC-10, RC-35), reaction fan-out (RC-12), retention (RC-30), all client tickets.

Renames from the tickets, decided 2026-11-09:

- `frame_assets` → `reacts`; `frame_asset_id` → `react_id`; `frame_key` → `react_key`.
- `conversation_events` → `observation_events`.

## 3. Decisions

1. **All FKs now, with auto-registration** (option B). Every identity FK is enforced from ZL-M9 on. Until
   RC-27 makes login the source of users and devices, the write paths register what they see.
2. **`devices` is keyed `(user_id, device_id)`**, not `device_id` alone: device names are only unique per
   user (the same bug `messages_dedupe` already fixed once). `device_id` stays text.
3. **Login fields are nullable.** `users.login_name_norm` and `password_hash` are NULL for an
   auto-registered or backfilled user (cannot log in) and set together by RC-27 signup. This replaces the
   ticket's NOT NULL + placeholder: auto-registering "Alice" and "alice" must not fail a send on the
   unique login name.
4. **`recalled_at` already exists** (ZL-M4). RC-5/RC-32 reuse it; no column is added.
5. **One dedupe namespace for reaction add and remove**, enforced by the index instead of a fingerprint
   column (departure from RC-6).
6. **No `payload jsonb`** on events and **no `published_at`** on the outbox: nothing reads them, and
   outbox rows keep being deleted once published.
7. **Noop events consume an `event_seq`** so the counter has no gaps; SYNC skips `is_noop` rows.
8. **`group_full` is a database trigger**, so two concurrent joins can't both pass at 999 members.
9. **Receipts stay max-merged in Redis and are flushed to Postgres in batches** (about once per second per
   core), not written through per frame.

## 4. Section layout

Appended in this order; each block is: `CREATE … IF NOT EXISTS` → backfill (`INSERT … SELECT … ON CONFLICT
DO NOTHING`) → FKs. Postgres has no `ADD CONSTRAINT IF NOT EXISTS`, so every FK and added CHECK is wrapped:

```sql
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'conv_members_user_fk') THEN
        ALTER TABLE conv_members ADD CONSTRAINT conv_members_user_fk
            FOREIGN KEY (user_id) REFERENCES users (user_id);
    END IF;
END $$;
```

1. Identity: `users`, `devices`, `auth_sessions`
2. Conversations and members: `conversations`, `conv_event_counter`, `conv_members` columns, `group_full`
3. Reacts: `reacts`, `message_reactions`, `messages.reaction_revision`
4. `observation_events` + backfill + counter backfill
5. Outbox re-key

## 5. Schema

### 5.1 Identity (RC-26, RC-27)

```sql
CREATE TABLE IF NOT EXISTS users (
    user_id         text        PRIMARY KEY,
    display_name    text        NOT NULL CHECK (length(display_name) > 0),
    login_name_norm text        UNIQUE CHECK (length(login_name_norm) > 0),
    phone_e164      text        UNIQUE,
    password_hash   text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    disabled_at     timestamptz,
    CHECK ((login_name_norm IS NULL) = (password_hash IS NULL))
);

CREATE TABLE IF NOT EXISTS devices (
    user_id      text        NOT NULL REFERENCES users (user_id),
    device_id    text        NOT NULL,
    platform     text        NOT NULL DEFAULT 'unknown'
                 CHECK (platform IN ('web', 'electron', 'cli', 'unknown')),
    label        text,
    created_at   timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz,
    revoked_at   timestamptz,
    PRIMARY KEY (user_id, device_id)
);

CREATE TABLE IF NOT EXISTS auth_sessions (
    session_id         uuid        PRIMARY KEY,
    user_id            text        NOT NULL,
    device_id          text        NOT NULL,
    refresh_token_hash text        NOT NULL UNIQUE,   -- hash only; the raw token is never stored
    created_at         timestamptz NOT NULL DEFAULT now(),
    expires_at         timestamptz NOT NULL,
    revoked_at         timestamptz,
    CHECK (expires_at > created_at),
    FOREIGN KEY (user_id, device_id) REFERENCES devices (user_id, device_id)
);
CREATE INDEX IF NOT EXISTS auth_sessions_user_device ON auth_sessions (user_id, device_id);
CREATE INDEX IF NOT EXISTS auth_sessions_expiry ON auth_sessions (expires_at) WHERE revoked_at IS NULL;
```

Backfill: `users` from distinct `conv_members.user_id` ∪ `messages.sender_user` (`display_name =
user_id`); `devices` from distinct `(messages.sender_user, messages.sender_device)`.

Identity FKs (guarded): `conv_members (user_id)` → `users`; `messages (sender_user, sender_device)` →
`devices`; `observation_events (actor_user, actor_device)` → `devices`; `message_reactions (user_id)` →
`users`. No FK on `audit_log` (it must record unknown or refused actors), `media.owner` or `e2e_*`.

**Auto-registration.** `store.Append`, the add-member path and later `ApplyReaction` start their
transaction with one CTE statement that inserts the user, the device, the conversation and its
`conv_event_counter` row with `ON CONFLICT DO NOTHING`, and returns `users.disabled_at` and
`devices.revoked_at`. Either set → the write is refused with `user_disabled` / `device_revoked`. A conflict
never updates the existing row, so auto-registration cannot un-revoke a device.

### 5.2 Conversations and members (RC-4, RC-15)

```sql
CREATE TABLE IF NOT EXISTS conversations (
    conv_id    bigint      PRIMARY KEY,
    kind       text        NOT NULL DEFAULT 'group' CHECK (kind IN ('direct', 'group')),
    title      text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Its own row so a reaction burst doesn't lock what message sends need (RC-4 edge case #1).
CREATE TABLE IF NOT EXISTS conv_event_counter (
    conv_id        bigint PRIMARY KEY REFERENCES conversations (conv_id),
    next_event_seq bigint NOT NULL DEFAULT 1
);

ALTER TABLE conv_members ADD COLUMN IF NOT EXISTS role          text        NOT NULL DEFAULT 'member';
ALTER TABLE conv_members ADD COLUMN IF NOT EXISTS joined_at     timestamptz NOT NULL DEFAULT now();
ALTER TABLE conv_members ADD COLUMN IF NOT EXISTS left_at       timestamptz;
ALTER TABLE conv_members ADD COLUMN IF NOT EXISTS delivered_seq bigint      NOT NULL DEFAULT 0;
ALTER TABLE conv_members ADD COLUMN IF NOT EXISTS read_seq      bigint      NOT NULL DEFAULT 0;
-- guarded CHECKs: role IN ('owner','member');
--                 left_at IS NULL OR left_at >= joined_at;
--                 0 <= read_seq AND read_seq <= delivered_seq
```

Backfill `conversations` from distinct `conv_id` in `conv_members` ∪ `messages`: exactly 2 members →
`direct`, otherwise `group` (seed: conv 1 direct, conv 2 group). FKs (guarded): `conv_members (conv_id)`
and `messages (conv_id)` → `conversations`.

**`group_full`.** `BEFORE INSERT OR UPDATE OF left_at ON conv_members FOR EACH ROW`: when the new row is
active (`left_at IS NULL`), lock the conversation (`SELECT … FROM conversations … FOR UPDATE`), count
active members other than this one, and at 1,000 `RAISE EXCEPTION USING ERRCODE = 'check_violation',
MESSAGE = 'group_full'`. The store maps it to the `group_full` error code. Created with
`CREATE OR REPLACE FUNCTION` + `DROP TRIGGER IF EXISTS` like `conv_members_notify`.

**Membership semantics change.** Active member = `left_at IS NULL`. Leaving becomes `UPDATE … SET left_at
= now()` instead of `DELETE`, which keeps the leaver's reactions (RC-2 Q7); `conv_members_notify` already
fires on UPDATE. `internal/members`, `fanout` and router authorization must filter `left_at IS NULL`.

**Receipts.** Cursors stay per (user, conversation), max-merged. Writes are
`read_seq = GREATEST(read_seq, $n), delivered_seq = GREATEST(delivered_seq, $n)` for READ (so a READ
arriving before its DELIVERED can't break the CHECK) and `delivered_seq = GREATEST(delivered_seq, $n)`
for DELIVERED. The core keeps Redis as the fast copy, marks cursors dirty and flushes them about once per
second in one `UPDATE conv_members … FROM (VALUES …)`. `INBOX_RESULT` falls back to Postgres when Redis
has no value. A Redis flush therefore loses at most the last unflushed second.

### 5.3 Reacts and reactions (RC-3, RC-5)

```sql
CREATE TABLE IF NOT EXISTS reacts (
    react_id       uuid        PRIMARY KEY,
    react_key      text        NOT NULL,
    asset_version  int         NOT NULL CHECK (asset_version > 0),
    display_name   text        NOT NULL,
    renderer       text        NOT NULL CHECK (renderer IN ('svg', 'dotlottie')),
    static_path    text        NOT NULL CHECK (static_path !~ '^[a-z]+:'),
    animation_path text        CHECK (animation_path !~ '^[a-z]+:'),
    content_sha256 text        NOT NULL,
    duration_ms    int         CHECK (duration_ms > 0),
    status         text        NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'retired')),
    created_at     timestamptz NOT NULL DEFAULT now(),
    UNIQUE (react_key, asset_version),
    UNIQUE (react_id, react_key)                       -- target of the composite FK below
);
CREATE UNIQUE INDEX IF NOT EXISTS reacts_one_published ON reacts (react_key) WHERE status = 'published';

CREATE TABLE IF NOT EXISTS message_reactions (
    conv_id     bigint      NOT NULL,
    message_seq bigint      NOT NULL,
    user_id     text        NOT NULL REFERENCES users (user_id),
    react_key   text        NOT NULL,
    react_id    uuid        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (conv_id, message_seq, user_id, react_key),
    FOREIGN KEY (conv_id, message_seq) REFERENCES messages (conv_id, seq),
    FOREIGN KEY (react_id, react_key)  REFERENCES reacts (react_id, react_key)
);
CREATE INDEX IF NOT EXISTS message_reactions_by_react
    ON message_reactions (conv_id, message_seq, react_key, created_at, user_id);

ALTER TABLE messages ADD COLUMN IF NOT EXISTS reaction_revision bigint NOT NULL DEFAULT 0;
-- guarded CHECK (reaction_revision >= 0)
```

- Seed `like`, `heart`, `haha`, `wow`, `sad`, `angry` (version 1, fixed uuids, relative static paths)
  `ON CONFLICT DO NOTHING`, so the demo and tests have reacts without running the loader.
- `chat reacts load <manifest.json>` upserts from a trusted manifest; retiring sets `status = 'retired'`.
  Retired rows stay for rendering; a REACT add naming one is rejected `frame_retired` (RC-9).
- The composite FK stops a row claiming `heart` while pointing at the `like` asset.
- No `ON DELETE CASCADE`: messages are never deleted (recall keeps the row).
- Recall and ApplyReaction both lock the message row `FOR UPDATE`; that is what keeps reactions off a
  recalled message (RC-32). No extra trigger.
- Do not add the ERD's old `frame_asset_id` / `frame_updated_by` / `frame_updated_at` columns on messages.

### 5.4 observation_events (RC-6)

```sql
CREATE TABLE IF NOT EXISTS observation_events (
    conv_id           bigint      NOT NULL,
    event_seq         bigint      NOT NULL,
    kind              text        NOT NULL CHECK (kind IN
                      ('message_created', 'reaction_added', 'reaction_removed', 'reactions_cleared')),
    message_seq       bigint      NOT NULL,
    actor_user        text        NOT NULL,
    actor_device      text        NOT NULL,
    client_event_id   text        NOT NULL,
    react_key         text,
    react_id          uuid,
    reaction_revision bigint      NOT NULL DEFAULT 0,
    is_noop           boolean     NOT NULL DEFAULT false,
    created_at        timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (conv_id, event_seq),
    FOREIGN KEY (conv_id, message_seq)     REFERENCES messages (conv_id, seq),
    FOREIGN KEY (actor_user, actor_device) REFERENCES devices (user_id, device_id),
    FOREIGN KEY (react_id, react_key)      REFERENCES reacts (react_id, react_key),  -- skipped when react_id IS NULL
    CHECK (kind <> 'message_created'
           OR (NOT is_noop AND react_key IS NULL AND react_id IS NULL AND reaction_revision = 0)),
    CHECK (kind <> 'reaction_added'    OR (react_key IS NOT NULL AND react_id IS NOT NULL)),
    CHECK (kind <> 'reaction_removed'  OR react_key IS NOT NULL),
    CHECK (kind <> 'reactions_cleared' OR (NOT is_noop AND react_key IS NULL AND react_id IS NULL)),
    CHECK (kind = 'message_created' OR is_noop OR reaction_revision > 0)
);

-- One namespace for add and remove: a retried client_op_id can never become a second event.
CREATE UNIQUE INDEX IF NOT EXISTS observation_events_dedupe
    ON observation_events (actor_user, actor_device, client_event_id)
    WHERE kind IN ('reaction_added', 'reaction_removed');
CREATE UNIQUE INDEX IF NOT EXISTS observation_events_one_created
    ON observation_events (conv_id, message_seq) WHERE kind = 'message_created';
CREATE UNIQUE INDEX IF NOT EXISTS observation_events_revision
    ON observation_events (conv_id, message_seq, reaction_revision)
    WHERE kind <> 'message_created' AND NOT is_noop;
CREATE INDEX IF NOT EXISTS observation_events_usage
    ON observation_events (actor_user, react_key) WHERE kind = 'reaction_added' AND NOT is_noop;
```

- **Dedupe.** On a dedupe hit the store reads the stored row and compares `kind`, `react_key`, `react_id`;
  a mismatch is rejected `client_op_reused`. Messages and recalls keep their dedupe in `messages`.
- **Noop** (re-add of a react the member has, remove of one they don't): an event row with
  `is_noop = true`, no revision bump, no `message_reactions` change, no outbox row. It consumes an
  `event_seq`; SYNC skips noop rows.
- **Backfill.** For every message (recall rows included) without a `message_created` event, insert one
  with `event_seq = <conversation's current max event_seq, or 0> + row_number() OVER (PARTITION BY conv_id
  ORDER BY seq)`, `actor = (sender_user, sender_device)`, `client_event_id = client_msg_id`,
  `ON CONFLICT DO NOTHING`. Re-running after an old binary wrote event-less messages fills them in after
  the existing events instead of colliding. Then upsert `conv_event_counter` to
  `GREATEST(next_event_seq, max(event_seq) + 1)`.
- **Write path.** `store.Append` allocates with `UPDATE conv_event_counter SET next_event_seq =
  next_event_seq + 1 WHERE conv_id = $1 RETURNING next_event_seq - 1` and writes the event in the same
  transaction as the message and the outbox row.

### 5.5 Outbox re-key (RC-7)

A reaction on message 5 would collide with message 5's own pending outbox row under `(conv_id, seq)`, so
reaction fan-out (RC-12) needs the new key. `seq` stays `NOT NULL` and means the event's message seq.

1. `ADD COLUMN IF NOT EXISTS event_seq bigint`, `locked_until timestamptz`, `lock_token uuid`,
   `last_error text NOT NULL DEFAULT ''`. `attempts` and `next_try` stay as the backoff.
2. Backfill `outbox.event_seq` from the matching `message_created` event.
3. Guarded `DO $$` block, run only while the primary key is still `(conv_id, seq)`: delete rows still
   lacking `event_seq` (none expected after step 2), `SET NOT NULL`, drop the old primary key,
   `ADD PRIMARY KEY (conv_id, event_seq)`.
4. Rebuild `outbox_part` as `(part, conv_id, event_seq)` (drop + create when its definition differs).
   `part` and `outbox_next_try` are unchanged.

Relay (`internal/relay`):

- Claim: `UPDATE outbox SET locked_until = now() + $lease, lock_token = gen_random_uuid() WHERE (conv_id,
  event_seq) IN (SELECT conv_id, event_seq FROM outbox WHERE next_try <= now() AND (locked_until IS NULL
  OR locked_until < now()) ORDER BY next_try LIMIT $n FOR UPDATE SKIP LOCKED) RETURNING …`.
- Delete after publish `WHERE conv_id = $1 AND event_seq = $2 AND lock_token = $3`: a sweeper whose lease
  expired can't delete a row someone else has claimed since, and two racing sweepers can't both publish.
- Failure: `attempts + 1`, `last_error`, `next_try` = capped backoff with jitter (computed in Go).

**Deploy.** The SQL ships inside the binary, so the new key and the relay that reads it always ship
together. A core still on the old binary would insert outbox rows without `event_seq` and fail, so ZL-M9
requires restarting all cores together (as the demo already does). Mixed-version rolling deploys are not
supported for this step.

## 6. Code changes that ship with the schema

- **`store.Append` order changes** (a `backend/CLAUDE.md` invariant, so update its wording there too).
  Still one transaction, ACK after commit:
  auto-registration → dedupe → epoch fencing → message insert (recall: blank the original, and from
  RC-32 clear reactions) → `message_created` event → outbox insert → optional notify.
  Auto-registration has to come first because the message insert needs the user, device, conversation
  and counter rows to exist.
- Auto-registration statement + `user_disabled` / `device_revoked` errors in `store.Append` and the
  add-member path.
- New error codes `user_disabled`, `device_revoked`, `group_full`, `client_op_reused` are rewritten for
  v1 sockets in `internal/cs/compat.go` (DeskFlow is a v1 client).
- README milestone list and `docs/ONBOARDING.md` gain a ZL-M9 entry (teaching material rule).
- `left_at IS NULL` filter in `internal/members`, `fanout` and router authorization; leave = UPDATE.
- `message_created` event + `event_seq` outbox key written by `store.Append`.
- Batched cursor flush to Postgres in the core; `INBOX_RESULT` falls back to Postgres.
- Leased claim and token-checked delete in `internal/relay`.
- `group_full` error mapping.
- `chat reacts load` command and the `internal/domain/reaction` value for a react.

## 7. Testing

Migration (`internal/store`):

- Fresh database: apply `migrations.SQL` twice; the second run succeeds and `pg_constraint` /
  `pg_indexes` listings are identical before and after.
- Upgrade: fixture `testdata/001_init_pre_m9.sql` (the file at `365224b`), plus legacy rows (non-seed
  senders and devices, a pending outbox row, a recall), then the current SQL twice. Check: every sender
  has a `users` row and every (sender, device) a `devices` row; conv 1 direct, conv 2 group; exactly one
  `message_created` per message; counter = max `event_seq` + 1; the outbox row has `event_seq` and the
  new key.

Constraints, one test each: duplicate reaction; `react_key` not matching `react_id`; non-noop reaction
event with revision 0; `reactions_cleared` with a key; `read_seq > delivered_seq`; 1,001st active member →
`group_full`, and two concurrent joins at 999 can't both pass; second published version of a key; URL in
`static_path`; revoked device and disabled user refused by `Append`; dedupe hit with a different op →
`client_op_reused`.

Plans: `EXPLAIN` shows the per-react count and who-reacted queries using `message_reactions_by_react`.

Relay: kill-core-mid-fan-out still re-delivers; two sweepers racing publish each row once.

Test reset (`internal/testenv/testenv.go`, `e2e/harness_test.go`): TRUNCATE adds `message_reactions`,
`observation_events`, `auth_sessions`, `conv_event_counter`. `users`, `devices`, `conversations`,
`conv_members`, `reacts` are not truncated, so the seed survives; auto-registration recreates truncated
counter rows. Tests that revoke or disable use unique names.

## 8. Changes found while planning

Reading the code for the implementation plan changed these points; they override the sections above.

1. There is no add-member code path: membership rows come from raw SQL (`internal/load`, `internal/sim`,
   tests). Membership registration and the `group_full` cap are therefore one `BEFORE INSERT OR UPDATE
   OF left_at` trigger function, `conv_members_admit()`, which inserts the user, the conversation and its
   counter row, then enforces the cap. No Go `group_full` mapping until an add-member API exists.
2. The members cache, fan-out and router all read through `store.Members` / `store.IsMember`; the
   `left_at IS NULL` filter goes there and in `store.ConvDevices`, not in each caller.
3. The Postgres receipt fallback belongs in the SYNC receipt snapshot (`router.go`, the
   `Inbox.Receipts` call), not `INBOX_RESULT`.
4. `client_op_reused` is produced by ApplyReaction (RC-9) and ships with it, not with ZL-M9.
5. Fan-out completion must delete outbox rows by `event_seq`, so `proto.Message` gains `EventSeq int64`
   tagged `json:"-"` (internal, never on the wire), set by `store.Append`.

Gate before merge: `go test ./...` (architecture boundary tests included) and the e2e suite pass;
`chat sim` at 1,000 users shows no send p99 regression. If the auto-registration statement regresses it,
add an in-process cache of known (user, device) pairs that skips the statement after the first send.
