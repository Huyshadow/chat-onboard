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
-- a conversation that only has messages) a group.
INSERT INTO conversations (conv_id, kind)
SELECT c.conv_id, CASE WHEN count(m.user_id) = 2 THEN 'direct' ELSE 'group' END
FROM (SELECT conv_id FROM conv_members UNION SELECT conv_id FROM messages) AS c
LEFT JOIN conv_members m ON m.conv_id = c.conv_id
GROUP BY c.conv_id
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
-- insert passes. A BEFORE row trigger registers the user and the conversation (which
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

-- v1/4 (spec §6.5, §10 F2c; plan Task 0): the MR-1 event log is gone. A tap is no longer an
-- "observation event" with its own counter: sends stop writing `message_created` events, a react
-- op is a row of react_ops (below), and the pts log (user_updates) is the one order a client
-- follows. `observation_events` and `conv_event_counter` are dropped here, after the outbox no
-- longer needs them; the DROPs bring a dev DB from the MR-1 era (and the shared test database) to
-- the same shape. A fresh database never had them.
--
-- Outbox (ZL-M2, ZL-M9 RC-7, re-keyed again in v1/4, Ruling R2). The row says "this write was
-- committed and may still need fan-out", for a message, a recall or a react. It is keyed by
-- (conv_id, server_id, kind, rev): a message and the react rows about it never collide, and one
-- react row per rev. message/recall rows use rev 0, react rows their rev. The pts log cannot tell
-- "delivered" from "not yet", so without this row a lost push in a quiet chat would wait for the
-- next getDifference trigger (G8 needs the sweeper).
-- A lease replaces the old long claim transaction: locked_until says "a sweeper owns this row until
-- then", lock_token says WHICH sweeper, so a late sweeper can't delete a row someone else reclaimed.
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS kind         text   NOT NULL DEFAULT 'message';
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS rev          bigint NOT NULL DEFAULT 0;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS locked_until timestamptz;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS lock_token   uuid;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS last_error   text NOT NULL DEFAULT '';

-- Switch the key once. The guard reads the CURRENT primary key columns, so a rerun does nothing.
-- A database from the MR-1 era keys its rows by event_seq: rows of react events mean nothing any
-- more (their reaction state is in message_reactions, a client gets it from getDifference) and go;
-- a message_created row becomes a (message | recall, 0) row of its message. Dropping event_seq
-- drops the old primary key and the partition index that named it. The constraint is dropped by
-- looked-up name when there is one, because the name belongs to whichever binary created the table.
DO $$
DECLARE pk text;
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = current_schema() AND table_name = 'outbox' AND column_name = 'event_seq') THEN
        IF to_regclass('observation_events') IS NOT NULL THEN
            DELETE FROM outbox o USING observation_events e
             WHERE o.conv_id = e.conv_id AND o.event_seq = e.event_seq AND e.kind <> 'message_created';
        END IF;
        ALTER TABLE outbox DROP COLUMN event_seq;
    END IF;
    IF (SELECT array_agg(a.attname ORDER BY a.attname)
          FROM pg_index i
          JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
         WHERE i.indrelid = 'outbox'::regclass AND i.indisprimary)
       IS DISTINCT FROM ARRAY['conv_id', 'kind', 'rev', 'server_id']::name[] THEN
        UPDATE outbox o SET kind = 'recall' FROM messages m
         WHERE m.conv_id = o.conv_id AND m.server_id = o.server_id AND m.kind = 'recall';
        SELECT conname INTO pk FROM pg_constraint WHERE conrelid = 'outbox'::regclass AND contype = 'p';
        IF pk IS NOT NULL THEN
            EXECUTE format('ALTER TABLE outbox DROP CONSTRAINT %I', pk);
        END IF;
        ALTER TABLE outbox ADD PRIMARY KEY (conv_id, server_id, kind, rev);
    END IF;
END $$;

-- The pump's partition index follows the key. (Dropping event_seq above removed the MR-1 one.)
CREATE INDEX IF NOT EXISTS outbox_part ON outbox (part, conv_id, server_id);

DROP TABLE IF EXISTS observation_events;
DROP TABLE IF EXISTS conv_event_counter;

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

-- Multi-react (MR-1, Notion "Multi-react redesign", 15 Nov 2026), as v1/4 keeps it: every member
-- keeps a count per react on a message (message_reactions, one row per (message, member, react)),
-- and messages.reaction_revision is +1 per accepted add or clear under the message row's FOR UPDATE
-- lock (the same lock recall takes, which keeps a react off a recalled message; recall deletes the
-- rows). The log of ops is react_ops (v1/4 section at the end of this file).
-- Databases that ran the RF-1 draft (test and e2e databases only) lose its frame table.
DROP TABLE IF EXISTS message_frames;
ALTER TABLE message_reactions ADD COLUMN IF NOT EXISTS count int NOT NULL DEFAULT 1;
ALTER TABLE message_reactions ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'message_reactions_count_check' AND conrelid = 'message_reactions'::regclass) THEN
        ALTER TABLE message_reactions ADD CONSTRAINT message_reactions_count_check CHECK (count > 0);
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
--   - (conv_id, server_id, kind, rev) finds a write's rows again: a duplicate SEND returns its pts,
--     and the outbox sweeper re-reads per-message pts for a redelivery (both range-aware). rev is
--     the reaction_revision a `react` update was written at (v1/4, one row per applied tap per
--     member, pts_count 1), or the rev a `react_read` update says its owner had seen (v1/5, one row
--     per item in the reader's OWN log only); it is NULL for every other kind.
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
    rev        bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, pts)
);
ALTER TABLE user_updates ADD COLUMN IF NOT EXISTS rev bigint;
-- The index follows the key (v1/4): rebuilt only when its definition differs, so a rerun does not
-- rewrite it.
DO $$ BEGIN
    IF to_regclass('user_updates_write') IS NOT NULL
       AND pg_get_indexdef(to_regclass('user_updates_write')) NOT LIKE '%(conv_id, server_id, kind, rev)' THEN
        DROP INDEX user_updates_write;
    END IF;
END $$;
CREATE INDEX IF NOT EXISTS user_updates_write ON user_updates (conv_id, server_id, kind, rev);

-- v1/4 react ops (spec §6.5, §8.8; Ruling R2). EVERY reaction op a core decides is a row, so one
-- table answers "what happened in this chat": applied ones with their rev and the actor's count
-- after it, REJECTED ones with their code and no rev. It is three things at once:
--   - the dedupe store: a resend of (user, device, client_react_id) is answered from this row (an
--     applied id gets its ORIGINAL rev back, a rejected id the same code, other content is
--     id_reused), so a lost ACK never counts a tap twice;
--   - the op a getDifference join reads by (conv_id, server_id, rev = user_updates.rev), so the
--     client can match its own tap by client_react_id (D1);
--   - the table a person checks every event in (view conv_events below).
-- Never pruned (dev scale; an archive job is one statement later). A batch refused whole at the CS
-- (rate_limited) never reaches a core and is not a row. react_key and effect are what the client
-- sent: effect NULL is a click, 'big' a long press (it only picks the author's animation).
-- (conv_id, server_id, rev) is unique: the revision moves by one per applied op, under the
-- message row's lock.
CREATE TABLE IF NOT EXISTS react_ops (
    user_id         text        NOT NULL,
    device_id       text        NOT NULL,
    client_react_id text        NOT NULL,
    conv_id         bigint      NOT NULL,
    server_id       bigint      NOT NULL,
    rev             bigint      CHECK (rev > 0),
    react_key       text,
    op              text        NOT NULL CHECK (op IN ('add', 'clear')),
    effect          text        CHECK (effect IS NULL OR effect = 'big'),
    status          text        NOT NULL CHECK (status IN ('ok', 'rejected')),
    code            text,
    count           int,
    created_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, device_id, client_react_id),
    UNIQUE (conv_id, server_id, rev),
    CHECK ((status = 'ok') = (rev IS NOT NULL)),
    FOREIGN KEY (user_id, device_id) REFERENCES devices (user_id, device_id)
);
CREATE INDEX IF NOT EXISTS react_ops_conv ON react_ops (conv_id, created_at);

-- Every event of a chat in time order: messages, recalls and react ops. Read-only, for looking
-- (`chat events <conv>`); no write path touches it and it takes no lock. A message row is status
-- 'ok' (it exists), a recall is its own kind, a react row carries its rev, op and code.
CREATE OR REPLACE VIEW conv_events AS
SELECT m.conv_id, m.created_at AS at,
       CASE WHEN m.kind = 'recall' THEN 'recall' ELSE 'message' END AS kind,
       m.server_id, NULL::bigint AS rev, m.sender_user AS actor_user, m.sender_device AS actor_device,
       m.client_msg_id AS client_id, NULL::text AS react_key, NULL::text AS op,
       'ok'::text AS status, NULL::text AS code
  FROM messages m
UNION ALL
SELECT r.conv_id, r.created_at, 'react', r.server_id, r.rev, r.user_id, r.device_id,
       r.client_react_id, r.react_key, r.op, r.status, r.code
  FROM react_ops r
 ORDER BY 1, 2;


-- v1/5 custom reacts and the HTTP catalogue (spec §6.5 catalogue, §8.14). A custom react is a
-- reacts row with an owner; its bytes are media rows (owner = uploader), so no new table:
--   - owner_id NULL = builtin. media_id is the uploaded file, still_media_id the still image (the
--     PNG itself, a GIF's first frame, or a client-rendered Lottie frame 0). No FK to media: the
--     tests TRUNCATE media.
--   - asset_version is the react's rev: replace adds version + 1 and retires the old one.
--   - status 'deleted' on the newest version = the owner deleted the react: hidden in the picker,
--     still served by key so old messages keep drawing it. Delete adds that version (rev + 1), so
--     every catalogue change is a new row and created_at is the GET /reacts?since_rev= cursor.
--   - renderer gains png / gif / lottie, the custom react formats.
--   - reacts_owner serves the "My reacts" tab; reacts_owner_sha is the per-owner sha256 dedupe
--     (Ruling R10: never global, so a hash can't reveal what someone else uploaded).
ALTER TABLE reacts ADD COLUMN IF NOT EXISTS owner_id text REFERENCES users (user_id);
ALTER TABLE reacts ADD COLUMN IF NOT EXISTS media_id uuid;
ALTER TABLE reacts ADD COLUMN IF NOT EXISTS still_media_id uuid;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'reacts_status_v1_check' AND conrelid = 'reacts'::regclass) THEN
        ALTER TABLE reacts DROP CONSTRAINT IF EXISTS reacts_status_check;
        ALTER TABLE reacts ADD CONSTRAINT reacts_status_v1_check
            CHECK (status IN ('published', 'retired', 'deleted'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'reacts_renderer_v1_check' AND conrelid = 'reacts'::regclass) THEN
        ALTER TABLE reacts DROP CONSTRAINT IF EXISTS reacts_renderer_check;
        ALTER TABLE reacts ADD CONSTRAINT reacts_renderer_v1_check
            CHECK (renderer IN ('svg', 'dotlottie', 'png', 'gif', 'lottie'));
    END IF;
END $$;
CREATE INDEX IF NOT EXISTS reacts_owner ON reacts (owner_id) WHERE owner_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS reacts_owner_sha ON reacts (owner_id, content_sha256) WHERE status = 'published';
