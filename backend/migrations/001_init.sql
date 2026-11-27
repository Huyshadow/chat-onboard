-- Conversation Log (artifact §2 node "Conversation Log", §2b.5).
-- One row per message, stored ONCE no matter how many members the group has.
-- PRIMARY KEY (conv_id, server_id) is the same shape as Scylla's ((conv_id, bucket), server_id):
-- every read is "messages of one conversation in server_id order", a single index range scan.
CREATE TABLE IF NOT EXISTS messages (
    conv_id       bigint      NOT NULL,
    server_id     bigint      NOT NULL,
    server_msg_id uuid        NOT NULL,
    sender_user   text        NOT NULL,
    sender_device text        NOT NULL,
    client_msg_id text        NOT NULL,
    body          text        NOT NULL,
    epoch         bigint      NOT NULL,  -- which Sequencer lease wrote this row (audit for fencing)
    created_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (conv_id, server_id)
);

-- The durable dedupe window (artifact node "Dedupe window"). A retry with the same
-- (user, device, client_msg_id) can never become a second row, even if every core restarts.
-- sender_user is part of the key because device names ("phone", "pc") are only unique per
-- user; an earlier version keyed on (device, id) alone and let bob's message collide with
-- alice's. The DROP upgrades a database created by that version.
ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_sender_device_client_msg_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS messages_dedupe
    ON messages (sender_user, sender_device, client_msg_id);

-- Membership: the input to "authorize" (Router) and to "who receives it" (Fan-out).
CREATE TABLE IF NOT EXISTS conv_members (
    conv_id bigint NOT NULL,
    user_id text   NOT NULL,
    PRIMARY KEY (conv_id, user_id)
);

-- Fencing tokens, one row per Sequencer partition. A writer must present an epoch >= the
-- highest epoch ever seen for its partition, or its write is refused. This is what stops a
-- paused ex-owner from handing out seq numbers after a new owner took over.
CREATE TABLE IF NOT EXISTS partition_epoch (
    partition int    PRIMARY KEY,
    epoch     bigint NOT NULL
);

INSERT INTO partition_epoch SELECT g, 0 FROM generate_series(0, 15) AS g
ON CONFLICT DO NOTHING;

-- Seed data: conv 1 is a 1-1 chat, conv 2 a small group.
INSERT INTO conv_members VALUES
    (1, 'alice'), (1, 'bob'),
    (2, 'alice'), (2, 'bob'), (2, 'carol')
ON CONFLICT DO NOTHING;

-- Transactional outbox (ZL-M2). One row per committed message that still needs fan-out,
-- written in the SAME transaction as the message. "Saved" and "must be delivered" become one
-- atomic fact: there is no moment where the message exists but nobody knows to deliver it.
-- The fast path deletes the row after fan-out; the sweeper (internal/relay) handles rows whose
-- core died first. This plays the role of the artifact's Kafka topic msg.committed.
CREATE TABLE IF NOT EXISTS outbox (
    conv_id    bigint      NOT NULL,
    server_id  bigint      NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (conv_id, server_id)
);

-- Only for the old-schema upgrade test fixtures (testdata/001_init_pre_*.sql): v1 dev DBs are
-- recreated, not migrated. Delete this block together with those fixtures.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = current_schema() AND table_name = 'messages' AND column_name = 'seq') THEN
        ALTER TABLE messages RENAME COLUMN seq TO server_id;
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = current_schema() AND table_name = 'outbox' AND column_name = 'seq') THEN
        ALTER TABLE outbox RENAME COLUMN seq TO server_id;
    END IF;
END $$;

-- v1/2 (spec §6.1): no per-device sequence. SEND_BATCH sends one batch per chat at a time and
-- dedupe on (sender_user, sender_device, client_msg_id) makes every resend safe, so the ZL-M2
-- dev_seq/inc columns and their index are gone. The DROPs bring a dev DB created before v1/2
-- (and the shared test database) to the same shape; a fresh database never had them.
DROP INDEX IF EXISTS messages_dev_seq;
DROP INDEX IF EXISTS messages_dev_seq_u;
ALTER TABLE messages DROP COLUMN IF EXISTS dev_seq;
ALTER TABLE messages DROP COLUMN IF EXISTS inc;

-- Outbox backoff (review 2, finding #7): a row whose fan-out keeps failing is pushed later each
-- time, so a few poison rows can't hog every sweep while newer rows wait.
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS attempts int NOT NULL DEFAULT 0;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS next_try timestamptz NOT NULL DEFAULT now();

-- Media (ZL-M3). Bytes live on disk (internal/media); Postgres holds what is known about them.
-- UNIQUE (owner, sha256) is content addressing: posting the same file again returns the same id,
-- so a re-upload costs nothing. It is per owner on purpose: a global index would let anyone
-- learn that someone else already uploaded an exact file.
CREATE TABLE IF NOT EXISTS media (
    id         uuid        PRIMARY KEY,
    owner      text        NOT NULL,
    sha256     text        NOT NULL,
    size       bigint      NOT NULL,
    mime       text        NOT NULL,
    name       text        NOT NULL,
    chunk_size int         NOT NULL,
    complete   boolean     NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (owner, sha256)
);

-- One row per chunk whose bytes are already safely on disk. This IS the resume checkpoint: the
-- status bitmap is built from it. A row is inserted only after the chunk file was fsynced.
CREATE TABLE IF NOT EXISTS media_chunks (
    media_id uuid NOT NULL REFERENCES media (id) ON DELETE CASCADE,
    n        int  NOT NULL,
    PRIMARY KEY (media_id, n)
);

-- A message may carry one attachment. media_id is a real column (not just inside the JSON) so
-- "who may read this file?" is an index lookup: members of any conversation that references it.
-- attachment is the server's own snapshot {media_id, name, size, mime, sha256}, sent as-is.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_id uuid;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachment jsonb;
CREATE INDEX IF NOT EXISTS messages_media ON messages (media_id) WHERE media_id IS NOT NULL;

-- Recall (ZL-M4). A recall is a row of its own (kind 'recall', ref_seq = the recalled server_id), so
-- it is ordered, deduped and fanned out like any message. The original keeps its server_id and
-- server_msg_id but loses body and attachment; recalled_at says it happened.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS kind        text        NOT NULL DEFAULT 'msg';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS ref_seq     bigint;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS recalled_at timestamptz;

-- Database backstop for "a message is recalled at most once": the row lock in
-- Messages.AppendBatch is the normal guard, this catches an owner handover.
CREATE UNIQUE INDEX IF NOT EXISTS messages_recall_once
    ON messages (conv_id, ref_seq) WHERE kind = 'recall';

-- Kafka bus (ZL-M5). part = the sequencer/Kafka partition of the row (16 = sequencer.Partitions),
-- so the pump that owns partition p reads its rows through an index instead of scanning the
-- whole outbox. GENERATED: nothing can write a part that disagrees with conv_id.
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS part smallint
    GENERATED ALWAYS AS ((conv_id % 16)::smallint) STORED;
CREATE INDEX IF NOT EXISTS outbox_part ON outbox (part, conv_id, server_id);

-- Sweeper index (ZL-M6, audit P7). ClaimStale filters and orders by next_try every second on
-- every core; without an index that is a full scan of outbox, cheap while it is tiny but not
-- during the backlog a Redis outage builds up, which is exactly when the sweeper matters.
CREATE INDEX IF NOT EXISTS outbox_next_try ON outbox (next_try);

-- Membership change notifications (ZL-M6). Every core caches who is in which conversation
-- (internal/members); this trigger tells them, on COMMIT, which conversation changed, so an added
-- member is authorised and a removed one stops receiving within milliseconds instead of a TTL.
-- Row-level, so a TRUNCATE (tests only) notifies nobody; the cache's TTL covers that.
CREATE OR REPLACE FUNCTION conv_members_notify() RETURNS trigger AS $$
BEGIN
    IF TG_OP <> 'DELETE' THEN
        PERFORM pg_notify('members', NEW.conv_id::text);
    END IF;
    IF TG_OP <> 'INSERT' AND (TG_OP = 'DELETE' OR OLD.conv_id <> NEW.conv_id) THEN
        PERFORM pg_notify('members', OLD.conv_id::text);
    END IF;
    RETURN NULL;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS conv_members_notify ON conv_members;
CREATE TRIGGER conv_members_notify AFTER INSERT OR UPDATE OR DELETE ON conv_members
    FOR EACH ROW EXECUTE FUNCTION conv_members_notify();

-- Tamper-evident audit log (ZL-M7 A8, handbook ch16.3 and design drill 4). Every row stores the
-- hash of the row before it, so editing or deleting any row breaks the chain from there on and
-- `chat audit verify` names the first broken row. The triggers refuse UPDATE, DELETE and TRUNCATE
-- through ordinary SQL; whoever owns the table can still disable them (the tests do, to reset),
-- and the chain is what catches that. An emptied log still verifies, which is why the head hash
-- is copied out of the database: a fresh chain no longer reaching it is the evidence.
-- Rows hold who, what, which object and the outcome, never message or file content.
CREATE TABLE IF NOT EXISTS audit_log (
    id           bigserial PRIMARY KEY,
    at           timestamptz NOT NULL,
    actor_user   text NOT NULL,
    actor_device text NOT NULL,
    action       text NOT NULL,
    object       text NOT NULL,
    outcome      text NOT NULL,
    prev_hash    bytea NOT NULL,
    hash         bytea NOT NULL UNIQUE
);

CREATE OR REPLACE FUNCTION audit_log_append_only() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'audit_log is append-only';
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_log_append_only ON audit_log;
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log
    FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();
-- Row triggers don't fire on TRUNCATE, which would empty the log into a "valid" empty chain.
DROP TRIGGER IF EXISTS audit_log_no_truncate ON audit_log;
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
    FOR EACH STATEMENT EXECUTE FUNCTION audit_log_append_only();

-- End-to-end encryption (ZL-M7 A10, learning/chat/E2EE.md): the key directory, a mailbox for
-- sender-key distribution messages, the per-conversation mode, and the ciphertext column. The
-- server stores public keys and opaque bytes only; it can't read a sealed message or a mail item.
CREATE TABLE IF NOT EXISTS e2e_devices (
    user_id    text NOT NULL,
    device     text NOT NULL,
    ik_sig     bytea NOT NULL,          -- Ed25519 public identity (signs the SPK)
    ik_dh      bytea NOT NULL,          -- X25519 public identity (X3DH)
    spk_id     bigint NOT NULL,
    spk        bytea NOT NULL,
    spk_sig    bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, device)
);
CREATE TABLE IF NOT EXISTS e2e_prekeys (
    user_id text NOT NULL,
    device  text NOT NULL,
    key_id  bigint NOT NULL,
    pub     bytea NOT NULL,
    PRIMARY KEY (user_id, device, key_id)
);
CREATE TABLE IF NOT EXISTS e2e_mail (
    id          bigserial PRIMARY KEY,
    to_user     text NOT NULL,
    to_device   text NOT NULL,
    from_user   text NOT NULL,
    from_device text NOT NULL,
    sealed      bytea NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS e2e_mail_to ON e2e_mail (to_user, to_device, id);
CREATE TABLE IF NOT EXISTS e2e_convs (
    conv_id   bigint PRIMARY KEY,
    since_seq bigint NOT NULL          -- messages after this seq must be sealed
);
ALTER TABLE messages ADD COLUMN IF NOT EXISTS sealed bytea;

-- Media processing saga (ZL-M8, handbook ch11 "2PC vs saga", design drill 1 "upload, scan,
-- derive"). A completed upload starts a job in the same transaction as `complete` (the outbox
-- idea: no completed file without its job). Steps run one at a time, each committed with the
-- step it leads to; a permanent failure runs the compensation instead (delete the derivative,
-- quarantine the original). media.state: 'ready' (default, also every pre-saga upload),
-- 'processing', 'rejected'.
ALTER TABLE media ADD COLUMN IF NOT EXISTS state text NOT NULL DEFAULT 'ready';
CREATE TABLE IF NOT EXISTS media_jobs (
    media_id   uuid PRIMARY KEY REFERENCES media (id),
    step       text NOT NULL,                       -- the next step to run: scan, preview, done
    state      text NOT NULL DEFAULT 'running',     -- running, done, compensated
    attempts   int  NOT NULL DEFAULT 0,
    next_try   timestamptz NOT NULL DEFAULT now(),
    last_error text NOT NULL DEFAULT '',
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS media_jobs_due ON media_jobs (next_try) WHERE state = 'running';

-- ZL-M9: the Reaction Chat data model (spec: docs/superpowers/specs/2026-11-09-backend-schema-gaps-design.md).
-- Everything below is appended, never edited above, and every statement is safe to run again:
-- CREATE ... IF NOT EXISTS, backfills with ON CONFLICT DO NOTHING, CREATE OR REPLACE FUNCTION
-- + DROP TRIGGER IF EXISTS, and a pg_constraint check around every ADD CONSTRAINT (Postgres has
-- no ADD CONSTRAINT IF NOT EXISTS).
--
-- Identity (RC-26, RC-27). Until RC-27 makes login the source of users and devices, the write
-- paths REGISTER what they see: store.Append (register in identity.go) for the sender's user and
-- device, and the conv_members_admit() trigger below for members added by raw SQL. That lets every
-- identity FK be enforced now instead of "later, when login exists".
--
-- users: login_name_norm and password_hash are NULL for an auto-registered or backfilled user (it
-- cannot log in) and set TOGETHER by signup. A NOT NULL login name would make auto-registering
-- "Alice" and "alice" fail a send on the unique index.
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

-- devices is keyed (user_id, device_id), not device_id alone: device names ("phone") are only
-- unique per user, the same bug messages_dedupe already fixed once. revoked_at is what makes a
-- stolen device stop working; auto-registration never clears it (ON CONFLICT DO NOTHING).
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

-- auth_sessions is written by the `chat auth` service (login, refresh, logout) and by `chat user
-- disable`. Only the HASH of the refresh token is stored, so a database leak does not hand out
-- working sessions. previous_token_hash and rotated_at (added below) let a refresh be replayed
-- inside a short grace window and let a stale token past it be recognised as reuse.
CREATE TABLE IF NOT EXISTS auth_sessions (
    session_id         uuid        PRIMARY KEY,
    user_id            text        NOT NULL,
    device_id          text        NOT NULL,
    refresh_token_hash text        NOT NULL UNIQUE,
    created_at         timestamptz NOT NULL DEFAULT now(),
    expires_at         timestamptz NOT NULL,
    revoked_at         timestamptz,
    CHECK (expires_at > created_at),
    FOREIGN KEY (user_id, device_id) REFERENCES devices (user_id, device_id)
);
CREATE INDEX IF NOT EXISTS auth_sessions_user_device ON auth_sessions (user_id, device_id);
CREATE INDEX IF NOT EXISTS auth_sessions_expiry ON auth_sessions (expires_at) WHERE revoked_at IS NULL;

-- Auth-login: refresh-token rotation. Refresh looks a presented hash up in refresh_token_hash OR
-- previous_token_hash, so the previous column gets its own partial index.
ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS previous_token_hash text;
ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS rotated_at timestamptz;
CREATE INDEX IF NOT EXISTS auth_sessions_previous ON auth_sessions (previous_token_hash)
    WHERE previous_token_hash IS NOT NULL;

-- Backfill BEFORE the FKs: a database that already holds messages and members needs a user and a
-- device row for each of them, or ADD CONSTRAINT would fail on the existing data.
INSERT INTO users (user_id, display_name)
SELECT u, u FROM (
    SELECT user_id AS u FROM conv_members
    UNION
    SELECT sender_user FROM messages
) AS seen
ON CONFLICT DO NOTHING;

INSERT INTO devices (user_id, device_id)
SELECT DISTINCT sender_user, sender_device FROM messages
ON CONFLICT DO NOTHING;

-- Guarded FKs. The guard must look at THIS table: pg_constraint holds every schema's constraints,
-- and a name alone can match a constraint of the same name in another schema (the migration tests
-- run in a private schema while public already has these). Without the conrelid filter the guard
-- would skip the ADD and the tests would pass without the constraint ever existing.
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'conv_members_user_fk' AND conrelid = 'conv_members'::regclass) THEN
        ALTER TABLE conv_members ADD CONSTRAINT conv_members_user_fk
            FOREIGN KEY (user_id) REFERENCES users (user_id);
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'messages_sender_device_fk' AND conrelid = 'messages'::regclass) THEN
        ALTER TABLE messages ADD CONSTRAINT messages_sender_device_fk
            FOREIGN KEY (sender_user, sender_device) REFERENCES devices (user_id, device_id);
    END IF;
END $$;

-- Conversations (RC-4, RC-15 member half). One row per conversation, so a message and a member
-- have something to point at, and the cap below has something to lock.
CREATE TABLE IF NOT EXISTS conversations (
    conv_id    bigint      PRIMARY KEY,
    kind       text        NOT NULL DEFAULT 'group' CHECK (kind IN ('direct', 'group')),
    title      text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Its own row so a reaction burst doesn't lock what message sends need (RC-4 edge case #1).
-- Task 5 raises next_event_seq past the events a backfilled conversation already has.
CREATE TABLE IF NOT EXISTS conv_event_counter (
    conv_id        bigint PRIMARY KEY REFERENCES conversations (conv_id),
    next_event_seq bigint NOT NULL DEFAULT 1
);

-- Member fields. Active member = left_at IS NULL: leaving is an UPDATE, not a DELETE, so the
-- leaver's row (and, later, their reactions) survives while their access does not.
-- delivered_id / read_id are the receipt cursors, one pair per (user, conversation) (v1/3, ERD
-- names; were delivered_seq / read_seq). read_at is the server time read_id last moved. All three
-- only go up. A database from before v1/3 has its columns renamed in place (the CHECK follows).
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_name = 'conv_members' AND column_name = 'delivered_seq') THEN
        ALTER TABLE conv_members RENAME COLUMN delivered_seq TO delivered_id;
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_name = 'conv_members' AND column_name = 'read_seq') THEN
        ALTER TABLE conv_members RENAME COLUMN read_seq TO read_id;
    END IF;
END $$;
ALTER TABLE conv_members ADD COLUMN IF NOT EXISTS role          text        NOT NULL DEFAULT 'member';
ALTER TABLE conv_members ADD COLUMN IF NOT EXISTS joined_at     timestamptz NOT NULL DEFAULT now();
ALTER TABLE conv_members ADD COLUMN IF NOT EXISTS left_at       timestamptz;
ALTER TABLE conv_members ADD COLUMN IF NOT EXISTS delivered_id  bigint      NOT NULL DEFAULT 0;
ALTER TABLE conv_members ADD COLUMN IF NOT EXISTS read_id       bigint      NOT NULL DEFAULT 0;
ALTER TABLE conv_members ADD COLUMN IF NOT EXISTS read_at       timestamptz;

-- Backfill BEFORE the FKs, like users above: 2 members is a direct chat, anything else (including
-- a conversation that only has messages) a group. Every conversation also gets its counter.
INSERT INTO conversations (conv_id, kind)
SELECT c.conv_id, CASE WHEN count(m.user_id) = 2 THEN 'direct' ELSE 'group' END
FROM (SELECT conv_id FROM conv_members UNION SELECT conv_id FROM messages) AS c
LEFT JOIN conv_members m ON m.conv_id = c.conv_id
GROUP BY c.conv_id
ON CONFLICT DO NOTHING;

INSERT INTO conv_event_counter (conv_id) SELECT conv_id FROM conversations
ON CONFLICT DO NOTHING;

-- Guarded constraints; every guard filters on conrelid for the reason given at the identity FKs.
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'conv_members_conv_fk' AND conrelid = 'conv_members'::regclass) THEN
        ALTER TABLE conv_members ADD CONSTRAINT conv_members_conv_fk
            FOREIGN KEY (conv_id) REFERENCES conversations (conv_id);
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'messages_conv_fk' AND conrelid = 'messages'::regclass) THEN
        ALTER TABLE messages ADD CONSTRAINT messages_conv_fk
            FOREIGN KEY (conv_id) REFERENCES conversations (conv_id);
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'conv_members_role_check' AND conrelid = 'conv_members'::regclass) THEN
        ALTER TABLE conv_members ADD CONSTRAINT conv_members_role_check
            CHECK (role IN ('owner', 'member'));
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'conv_members_left_check' AND conrelid = 'conv_members'::regclass) THEN
        ALTER TABLE conv_members ADD CONSTRAINT conv_members_left_check
            CHECK (left_at IS NULL OR left_at >= joined_at);
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'conv_members_receipt_check' AND conrelid = 'conv_members'::regclass) THEN
        ALTER TABLE conv_members ADD CONSTRAINT conv_members_receipt_check
            CHECK (0 <= read_id AND read_id <= delivered_id);
    END IF;
END $$;

-- The membership half of registration and the member cap (50 since v1, spec §8.13; was 1,000). Membership rows come from raw
-- SQL (internal/load, internal/sim, tests), not from one Go path, so the rule lives where every
-- insert passes. A BEFORE row trigger registers the user, the conversation and its counter (which
-- is what lets the FKs above hold), then enforces the cap:
--   - the conversation row is locked FOR UPDATE, so two joins to one conversation run one after
--     the other and the second counts the first. Lock order is users -> conversations everywhere
--     (store.register does the same), so the two can't deadlock on each other.
--   - active members OTHER than this row are counted, so re-saving an active member, or the seed
--     INSERT ... ON CONFLICT DO NOTHING that reruns on every migrate, never trips the cap.
--   - at 50 the insert (or the un-leave UPDATE) fails with check_violation / 'group_full'.
-- One function and one trigger, not two: Postgres fires same-event triggers in name order, and the
-- cap needs the conversation row to exist, so registration and the cap must be in one body.
-- On UPDATE the three inserts are no-ops (the rows exist) and only a re-activation is counted.
-- Deadlock note: the users insert takes the new user's key. Two transactions that each add the same
-- NEW users to a conversation in opposite order could wait on each other; a multi-row add-member
-- path must insert its users in sorted order (none exists yet; raw SQL callers insert one
-- conversation's members in a single statement).
CREATE OR REPLACE FUNCTION conv_members_admit() RETURNS trigger AS $$
BEGIN
    INSERT INTO users (user_id, display_name) VALUES (NEW.user_id, NEW.user_id)
    ON CONFLICT DO NOTHING;
    INSERT INTO conversations (conv_id) VALUES (NEW.conv_id) ON CONFLICT DO NOTHING;
    INSERT INTO conv_event_counter (conv_id) VALUES (NEW.conv_id) ON CONFLICT DO NOTHING;
    IF NEW.left_at IS NULL THEN
        PERFORM 1 FROM conversations WHERE conv_id = NEW.conv_id FOR UPDATE;
        IF (SELECT count(*) FROM conv_members
            WHERE conv_id = NEW.conv_id AND user_id <> NEW.user_id AND left_at IS NULL) >= 50 THEN
            RAISE EXCEPTION 'group_full' USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS conv_members_admit ON conv_members;
CREATE TRIGGER conv_members_admit BEFORE INSERT OR UPDATE OF left_at ON conv_members
    FOR EACH ROW EXECUTE FUNCTION conv_members_admit();

-- Reacts (RC-3, RC-5). reacts is the catalogue: one row per VERSION of a react. A react changes by
-- adding a version and retiring the old one, never by editing it, because messages already sent
-- keep pointing at the asset they were sent with (retired rows stay for rendering).
--   - paths are relative to the client's asset root; the CHECKs refuse anything that starts with
--     a scheme ("https:", "data:"), so a bad row can't make a client fetch from elsewhere.
--   - reacts_one_published: at most one published version per key, enforced here and not in Go.
--   - UNIQUE (react_id, react_key) exists only to be the target of the composite FK below.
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
    UNIQUE (react_id, react_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS reacts_one_published ON reacts (react_key) WHERE status = 'published';

-- The six default reacts, so the demo and the tests have a catalogue without running
-- `chat reacts load`. The hash is a placeholder of 64 zeros; the loader writes the real one.
INSERT INTO reacts (react_id, react_key, asset_version, display_name, renderer, static_path, content_sha256)
SELECT v.id::uuid, v.k, 1, initcap(v.k), 'svg', 'reacts/' || v.k || '/1.svg', repeat('0', 64)
FROM (VALUES
    ('00000000-0000-7000-8000-000000000001', 'like'),
    ('00000000-0000-7000-8000-000000000002', 'heart'),
    ('00000000-0000-7000-8000-000000000003', 'haha'),
    ('00000000-0000-7000-8000-000000000004', 'wow'),
    ('00000000-0000-7000-8000-000000000005', 'sad'),
    ('00000000-0000-7000-8000-000000000006', 'angry')
) AS v(id, k)
ON CONFLICT DO NOTHING;

-- One row per (message, user, react). The reaction hangs off users, not conv_members, so a person
-- leaving (a left_at UPDATE, or even a DELETE of their member row) keeps what they reacted.
-- There is no ON DELETE CASCADE: messages are never deleted (recall blanks the row, it does not
-- remove it). The composite FK to reacts stops a row claiming 'heart' while pointing at the
-- 'like' asset. Recall and the reaction write both lock the message row FOR UPDATE, which is what
-- keeps a reaction off a recalled message; no trigger is needed for that.
CREATE TABLE IF NOT EXISTS message_reactions (
    conv_id     bigint      NOT NULL,
    message_seq bigint      NOT NULL,
    user_id     text        NOT NULL REFERENCES users (user_id),
    react_key   text        NOT NULL,
    react_id    uuid        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (conv_id, message_seq, user_id, react_key),
    FOREIGN KEY (conv_id, message_seq) REFERENCES messages (conv_id, server_id),
    FOREIGN KEY (react_id, react_key)  REFERENCES reacts (react_id, react_key)
);
-- Serves "count per react" for a message and "who reacted with this, oldest first" pages; the
-- primary key is ordered by user, which neither of those wants.
CREATE INDEX IF NOT EXISTS message_reactions_by_react
    ON message_reactions (conv_id, message_seq, react_key, created_at, user_id);

-- Bumped by every reaction change on the message, so a client can tell its copy of the counts is old.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS reaction_revision bigint NOT NULL DEFAULT 0;
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'messages_reaction_revision_check' AND conrelid = 'messages'::regclass) THEN
        ALTER TABLE messages ADD CONSTRAINT messages_reaction_revision_check
            CHECK (reaction_revision >= 0);
    END IF;
END $$;

-- Observation events (RC-6). One append-only log per conversation of everything a client can
-- observe happening to a message: it was created, a reaction was added or removed, the reactions
-- were cleared. (conv_id, event_seq) is the order; event_seq comes from conv_event_counter, inside
-- the same transaction as the change, so a rollback leaves no gap.
--   - A NOOP event (re-adding a react the member already has, removing one they don't) is still a
--     row: it consumes an event_seq, so the counter never has holes, and SYNC skips is_noop rows.
--     It bumps no reaction_revision and changes no message_reactions row.
--   - message_created events are written by store.Append (events.go) and, for messages that
--     predate this table, by the backfill below.
--   - The FK to reacts is composite and has a nullable column, so it is skipped when react_id IS
--     NULL (message_created, reactions_cleared).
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
    FOREIGN KEY (conv_id, message_seq)     REFERENCES messages (conv_id, server_id),
    FOREIGN KEY (actor_user, actor_device) REFERENCES devices (user_id, device_id),
    FOREIGN KEY (react_id, react_key)      REFERENCES reacts (react_id, react_key),
    CHECK (kind <> 'message_created'
           OR (NOT is_noop AND react_key IS NULL AND react_id IS NULL AND reaction_revision = 0)),
    CHECK (kind <> 'reaction_added'    OR (react_key IS NOT NULL AND react_id IS NOT NULL)),
    CHECK (kind <> 'reaction_removed'  OR react_key IS NOT NULL),
    CHECK (kind <> 'reactions_cleared' OR (NOT is_noop AND react_key IS NULL AND react_id IS NULL)),
    CHECK (kind = 'message_created' OR is_noop OR reaction_revision > 0)
);

-- One namespace for add and remove: a retried client_op_id can never become a second event.
-- Messages and recalls keep their dedupe in messages_dedupe.
CREATE UNIQUE INDEX IF NOT EXISTS observation_events_dedupe
    ON observation_events (actor_user, actor_device, client_event_id)
    WHERE kind IN ('reaction_added', 'reaction_removed');
-- A message has at most one creation event. This is also how a dedupe hit finds its event_seq.
CREATE UNIQUE INDEX IF NOT EXISTS observation_events_one_created
    ON observation_events (conv_id, message_seq) WHERE kind = 'message_created';
-- Each real (non-noop) reaction change moves the message's reaction_revision to a new value.
CREATE UNIQUE INDEX IF NOT EXISTS observation_events_revision
    ON observation_events (conv_id, message_seq, reaction_revision)
    WHERE kind <> 'message_created' AND NOT is_noop;
-- "Which reacts does this user use most": the usage ranking reads added, non-noop events.
CREATE INDEX IF NOT EXISTS observation_events_usage
    ON observation_events (actor_user, react_key) WHERE kind = 'reaction_added' AND NOT is_noop;

-- Backfill: every message (recall rows included) without a message_created event gets one,
-- numbered AFTER the conversation's current highest event_seq (0 if it has none), in server_id order.
-- Numbering from the current max, not from 1, is what makes a rerun safe: an old binary may have
-- written event-less messages into a conversation that already has events, and numbering from 1
-- would collide with them. The max subquery sees the statement's snapshot, so all rows of one
-- conversation share the same base. ON CONFLICT DO NOTHING covers a concurrent writer.
INSERT INTO observation_events (conv_id, event_seq, kind, message_seq, actor_user, actor_device, client_event_id)
SELECT m.conv_id,
       COALESCE((SELECT max(e.event_seq) FROM observation_events e WHERE e.conv_id = m.conv_id), 0)
           + row_number() OVER (PARTITION BY m.conv_id ORDER BY m.server_id),
       'message_created', m.server_id, m.sender_user, m.sender_device, m.client_msg_id
FROM messages m
WHERE NOT EXISTS (SELECT 1 FROM observation_events e
                  WHERE e.conv_id = m.conv_id AND e.message_seq = m.server_id AND e.kind = 'message_created')
ON CONFLICT DO NOTHING;

-- Then raise each counter to one past its conversation's highest event_seq. It only ever moves
-- forward (GREATEST, and the WHERE skips rows already ahead, so a rerun writes nothing); the
-- counter row exists for every conversation with a message (backfilled above).
INSERT INTO conv_event_counter (conv_id, next_event_seq)
SELECT conv_id, max(event_seq) + 1 FROM observation_events GROUP BY conv_id
ON CONFLICT (conv_id) DO UPDATE
    SET next_event_seq = GREATEST(conv_event_counter.next_event_seq, EXCLUDED.next_event_seq)
    WHERE conv_event_counter.next_event_seq < EXCLUDED.next_event_seq;

-- Outbox re-key and lease (ZL-M9, RC-7). A reaction on message 5 must not collide with message 5's
-- own pending row, so the outbox is keyed by the EVENT, not the message. `server_id` stays NOT NULL and
-- still names the message the event is about (ClaimStale joins messages on it).
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS event_seq    bigint;
-- A lease replaces the old long claim transaction: locked_until says "a sweeper owns this row until
-- then", lock_token says WHICH sweeper, so a late sweeper can't delete a row someone else reclaimed.
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS locked_until timestamptz;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS lock_token   uuid;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS last_error   text NOT NULL DEFAULT '';

-- Rows pending at upgrade time keep their place: their event_seq is the message_created event the
-- observation_events backfill above already wrote for them.
UPDATE outbox o SET event_seq = e.event_seq
  FROM observation_events e
 WHERE o.event_seq IS NULL
   AND e.conv_id = o.conv_id AND e.message_seq = o.server_id AND e.kind = 'message_created';

-- Switch the key once. The guard reads the CURRENT primary key columns, so a rerun (key already
-- (conv_id, event_seq)) does nothing. The constraint is dropped by looked-up name, not by a
-- hard-coded one, because the name belongs to whichever binary created the table.
DO $$
DECLARE pk text;
BEGIN
    IF (SELECT array_agg(a.attname ORDER BY a.attname) = ARRAY['conv_id', 'server_id']::name[]
          FROM pg_index i
          JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
         WHERE i.indrelid = 'outbox'::regclass AND i.indisprimary) THEN
        -- None expected after the backfill; a row with no event cannot be keyed, and its message
        -- is still in the log for SYNC to deliver.
        DELETE FROM outbox WHERE event_seq IS NULL;
        ALTER TABLE outbox ALTER COLUMN event_seq SET NOT NULL;
        SELECT conname INTO pk FROM pg_constraint WHERE conrelid = 'outbox'::regclass AND contype = 'p';
        EXECUTE format('ALTER TABLE outbox DROP CONSTRAINT %I', pk);
        ALTER TABLE outbox ADD PRIMARY KEY (conv_id, event_seq);
    END IF;
END $$;

-- The pump's partition index follows the key. Rebuilt only when its definition differs, so a rerun
-- does not rewrite an index on a busy table.
DO $$
BEGIN
    IF to_regclass('outbox_part') IS NULL
       OR pg_get_indexdef(to_regclass('outbox_part')) NOT LIKE '%(part, conv_id, event_seq)' THEN
        DROP INDEX IF EXISTS outbox_part;
        CREATE INDEX outbox_part ON outbox (part, conv_id, event_seq);
    END IF;
END $$;

-- Create conversation (DeskFlow "New chat"). Conversation ids used to come only from seeds and the
-- first message of an id nobody had used; the API draws them from a sequence. A rerun of this file
-- must not move the sequence back, so it is set once, past every id that exists, while it is unused.
-- CreateConversation also draws again on a collision, because a test or a script can still insert
-- an id by hand above the sequence.
CREATE SEQUENCE IF NOT EXISTS conversation_id_seq;
DO $$ BEGIN
    IF NOT (SELECT is_called FROM conversation_id_seq) THEN
        PERFORM setval('conversation_id_seq', GREATEST((SELECT COALESCE(max(conv_id), 0) FROM conversations), 1), false);
    END IF;
END $$;

-- Multi-react (MR-1, Notion "Multi-react redesign", 15 Nov 2026). Replaces the shared frame of
-- RF-1, which was never merged: every member keeps a count per react on a message, and each tap
-- adds 1 up to a cap (domain/reaction TapCap). Built on what the reaction tables above already had:
--   - message_reactions is the store: one row per (message, member, react), now with the count.
--     A clear deletes the member's rows; no row = no react.
--   - messages.reaction_revision is +1 per accepted add or clear (not per tap), under the message
--     row's FOR UPDATE lock (the same lock recall takes, which keeps a react off a recalled message;
--     recall deletes the rows).
--   - observation_events logs every op with the member's ABSOLUTE count after it (count) and the
--     taps asked for (delta). Clients set counts from it, so a replayed event changes nothing,
--     and a resent op_id with another delta is caught as ID_REUSE.
-- Databases that ran the RF-1 draft (test and e2e databases only) lose its frame rows and events.
ALTER TABLE message_reactions ADD COLUMN IF NOT EXISTS count int NOT NULL DEFAULT 1;
ALTER TABLE message_reactions ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'message_reactions_count_check' AND conrelid = 'message_reactions'::regclass) THEN
        ALTER TABLE message_reactions ADD CONSTRAINT message_reactions_count_check CHECK (count > 0);
    END IF;
END $$;

ALTER TABLE observation_events ADD COLUMN IF NOT EXISTS count int NOT NULL DEFAULT 0;
ALTER TABLE observation_events ADD COLUMN IF NOT EXISTS delta int NOT NULL DEFAULT 0;

-- RF-1 leftovers: frame events and their outbox rows go first (the kind CHECK below no longer
-- allows them), then the frame table, its constraints and indexes.
DO $$ BEGIN
    IF to_regclass('message_frames') IS NOT NULL THEN
        DELETE FROM outbox o USING observation_events e
         WHERE o.conv_id = e.conv_id AND o.event_seq = e.event_seq AND e.kind IN ('frame_selected', 'frame_removed');
        DELETE FROM observation_events WHERE kind IN ('frame_selected', 'frame_removed');
        DROP TABLE message_frames;
    END IF;
END $$;
ALTER TABLE observation_events DROP CONSTRAINT IF EXISTS observation_events_frame_selected_check;
ALTER TABLE observation_events DROP CONSTRAINT IF EXISTS observation_events_frame_removed_check;
DROP INDEX IF EXISTS observation_events_frame_usage;

-- The kind CHECK goes back to the RC-6 kinds (an RF-1 database had frame kinds added). The guard
-- reads the CURRENT definition, so a rerun does nothing.
DO $$
DECLARE c text;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint
               WHERE conrelid = 'observation_events'::regclass AND contype = 'c'
                 AND pg_get_constraintdef(oid) LIKE '%frame_removed%') THEN
        FOR c IN SELECT conname FROM pg_constraint
                  WHERE conrelid = 'observation_events'::regclass AND contype = 'c'
                    AND pg_get_constraintdef(oid) LIKE '%kind = ANY%' LOOP
            EXECUTE format('ALTER TABLE observation_events DROP CONSTRAINT %I', c);
        END LOOP;
        ALTER TABLE observation_events ADD CONSTRAINT observation_events_kind_check CHECK (kind IN
            ('message_created', 'reaction_added', 'reaction_removed', 'reactions_cleared'));
    END IF;
END $$;

-- A clear with nothing to clear is a no-op event like any other (it takes an event_seq and is
-- remembered for its op_id), so the RC-6 rule "a clear is never a no-op" is relaxed. An add
-- carries the count after it (at least 1) and the taps asked for.
DO $$
DECLARE c text;
BEGIN
    FOR c IN SELECT conname FROM pg_constraint
              WHERE conrelid = 'observation_events'::regclass AND contype = 'c'
                AND pg_get_constraintdef(oid) LIKE '%reactions_cleared%'
                AND pg_get_constraintdef(oid) LIKE '%NOT is_noop%' LOOP
        EXECUTE format('ALTER TABLE observation_events DROP CONSTRAINT %I', c);
    END LOOP;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'observation_events_cleared_check' AND conrelid = 'observation_events'::regclass) THEN
        ALTER TABLE observation_events ADD CONSTRAINT observation_events_cleared_check
            CHECK (kind <> 'reactions_cleared' OR (react_key IS NULL AND react_id IS NULL AND count = 0 AND delta = 0));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'observation_events_added_count_check' AND conrelid = 'observation_events'::regclass) THEN
        -- An add logged before counts existed was one tap.
        UPDATE observation_events SET count = 1, delta = 1 WHERE kind = 'reaction_added' AND count = 0;
        ALTER TABLE observation_events ADD CONSTRAINT observation_events_added_count_check
            CHECK (kind <> 'reaction_added' OR (count > 0 AND delta > 0));
    END IF;
END $$;

-- One dedupe namespace for the two ops a client sends: a retried op_id can never become a second
-- event, whichever kind it was. Rebuilt only when its definition differs, so a rerun does not
-- rewrite the index; the DO block makes drop and create one step.
DO $$
BEGIN
    IF to_regclass('observation_events_dedupe') IS NULL
       OR pg_get_indexdef(to_regclass('observation_events_dedupe')) NOT LIKE '%reactions_cleared%'
       OR pg_get_indexdef(to_regclass('observation_events_dedupe')) LIKE '%frame%' THEN
        DROP INDEX IF EXISTS observation_events_dedupe;
        CREATE UNIQUE INDEX observation_events_dedupe
            ON observation_events (actor_user, actor_device, client_event_id)
            WHERE kind IN ('reaction_added', 'reactions_cleared');
    END IF;
END $$;

-- Multi-react has no "remove one react" (that was RC-6's reaction_removed): a member only adds or
-- clears all of theirs. Take reaction_removed off the kind list, so nothing can write one by
-- mistake (the dedupe index above no longer covers it). The guard reads the current definitions,
-- so a rerun does nothing.
DO $$
DECLARE c text;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint
               WHERE conrelid = 'observation_events'::regclass AND contype = 'c'
                 AND pg_get_constraintdef(oid) LIKE '%reaction_removed%') THEN
        DELETE FROM outbox o USING observation_events e
         WHERE o.conv_id = e.conv_id AND o.event_seq = e.event_seq AND e.kind = 'reaction_removed';
        DELETE FROM observation_events WHERE kind = 'reaction_removed';
        FOR c IN SELECT conname FROM pg_constraint
                  WHERE conrelid = 'observation_events'::regclass AND contype = 'c'
                    AND pg_get_constraintdef(oid) LIKE '%reaction_removed%' LOOP
            EXECUTE format('ALTER TABLE observation_events DROP CONSTRAINT %I', c);
        END LOOP;
        ALTER TABLE observation_events DROP CONSTRAINT IF EXISTS observation_events_kind_check;
        ALTER TABLE observation_events ADD CONSTRAINT observation_events_kind_check
            CHECK (kind IN ('message_created', 'reaction_added', 'reactions_cleared'));
    END IF;
END $$;

-- Receiver play (reaction Lottie worker, 25 Nov 2026): how the sender tapped, so the message
-- author's pill plays what the sender saw. NULL is a click (the tap play), 'big' a long press (the
-- 160 px play). It only picks an animation: it is not part of the op's dedupe (a resend with
-- another effect still gets its first answer), and rows written before it read as a click.
ALTER TABLE observation_events ADD COLUMN IF NOT EXISTS effect text;
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'observation_events_effect_check' AND conrelid = 'observation_events'::regclass) THEN
        ALTER TABLE observation_events ADD CONSTRAINT observation_events_effect_check
            CHECK (effect IS NULL OR (effect = 'big' AND kind = 'reaction_added'));
    END IF;
END $$;

-- v1 per-user update log (spec §6.1, §10 F2/F6/G1; Telegram-style pts). Every write a user must
-- see (a message or recall in one of their conversations, their own READ, a membership change)
-- takes the next pts in THAT USER's log, in the same transaction as the write, so a client that
-- knows its pts can ask "what happened since?" (getDifference) and spot a gap in a push.
--   - user_pts holds each user's last pts. pruned_upto is the highest pts deleted by retention
--     (F6): a client below it is "too far behind"; a quiet account is never wiped.
--   - user_updates is the log: one row per (user, write). A write of n items takes ONE range per
--     user (pts_count = n, pts = the range end, F2b). No payload (F2d): getDifference joins the
--     current state by (conv_id, server_id). server_id is NULL where there is no message (conv).
--   - kinds: message, recall, read (my own READ, for my other devices), react, react_read,
--     conv, member_add, member_remove (G1). Others' DELIVERED/READ receipts are not in the log
--     (F2a): they are best-effort watermarks.
--   - A message range (v1/2 SEND_BATCH): a row of pts_count = n at server_id = end covers the n
--     messages with server_id in (end - n, end], one pts each: the message at sid has pts
--     pts - (end - sid). The n server_ids of one batch are contiguous, and a recall is always
--     alone, so a range has one kind.
--   - (conv_id, server_id, kind) finds a write's rows again: a duplicate SEND returns its pts, and
--     the outbox sweeper re-reads per-message pts for a redelivery (both range-aware).
--   - Retention prunes by pts (F6), which the primary key serves; there is no created_at index.
-- Lock order for every writer: sequencer mutex -> content rows -> conversations row (FOR SHARE by
-- a send, FOR UPDATE by a member change, so membership can't change mid-send) -> user_pts rows
-- sorted by user_id, LAST, just before COMMIT (postgres.appendUpdates).
CREATE TABLE IF NOT EXISTS user_pts (
    user_id     text   PRIMARY KEY,
    pts         bigint NOT NULL DEFAULT 0,
    pruned_upto bigint NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS user_updates (
    user_id    text        NOT NULL,
    pts        bigint      NOT NULL,
    pts_count  int         NOT NULL CHECK (pts_count > 0),
    kind       text        NOT NULL CHECK (kind IN ('message', 'recall', 'read', 'react', 'react_read',
                                                    'conv', 'member_add', 'member_remove')),
    conv_id    bigint      NOT NULL,
    server_id  bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, pts)
);
CREATE INDEX IF NOT EXISTS user_updates_write ON user_updates (conv_id, server_id, kind);
