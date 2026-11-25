-- Conversation Log (artifact §2 node "Conversation Log", §2b.5).
-- One row per message, stored ONCE no matter how many members the group has.
-- PRIMARY KEY (conv_id, server_id) is the same shape as Scylla's ((conv_id, bucket), id):
-- every read is "messages of one conversation in order", a single index range scan.
-- server_id (v2) is a 53-bit Snowflake minted on whichever core took the SEND
-- (internal/platform/snowflake): it orders messages and nothing else, so no core has to own a
-- conversation to write to it. Bubbles sort by it on every device.
CREATE TABLE IF NOT EXISTS messages (
    conv_id       bigint      NOT NULL,
    server_id     bigint      NOT NULL CHECK (server_id > 0),
    sender_user   text        NOT NULL,
    sender_device text        NOT NULL,
    client_msg_id text        NOT NULL,
    body          text        NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (conv_id, server_id)
);

-- The durable dedupe window (artifact node "Dedupe window"). A retry with the same
-- (user, device, client_msg_id) can never become a second row, even if every core restarts.
-- sender_user is part of the key because device names ("phone", "pc") are only unique per
-- user; an earlier version keyed on (device, id) alone and let bob's message collide with
-- alice's. A retry that hits it gets the first row's server_id back (ACK_BATCH DUP).
CREATE UNIQUE INDEX IF NOT EXISTS messages_dedupe
    ON messages (sender_user, sender_device, client_msg_id);

-- Membership: the input to "authorize" (Router) and to "who receives it" (Fan-out).
CREATE TABLE IF NOT EXISTS conv_members (
    conv_id bigint NOT NULL,
    user_id text   NOT NULL,
    PRIMARY KEY (conv_id, user_id)
);

-- Seed data: conv 1 is a 1-1 chat, conv 2 a small group.
INSERT INTO conv_members VALUES
    (1, 'alice'), (1, 'bob'),
    (2, 'alice'), (2, 'bob'), (2, 'carol')
ON CONFLICT DO NOTHING;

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

-- Recall (ZL-M4). A recall is a row of its own (kind 'recall', ref_server_id = the recalled
-- message), so it is ordered, deduped and fanned out like any message (Zalo: a recall is a new
-- msgId pointing at its target). The original keeps its server_id but loses body and attachment;
-- recalled_at says it happened.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS kind          text        NOT NULL DEFAULT 'msg';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS ref_server_id bigint;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS recalled_at   timestamptz;

-- Database backstop for "a message is recalled at most once": the row lock in Messages.Save is
-- the normal guard, this catches two cores recalling the same message at once.
CREATE UNIQUE INDEX IF NOT EXISTS messages_recall_once
    ON messages (conv_id, ref_server_id) WHERE kind = 'recall';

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
    since_server_id bigint NOT NULL    -- messages after this server_id must be sealed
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
-- delivered_id / read_id are the receipt cursors, one pair per (user, conversation): the highest
-- server_id delivered to / read on any device of the user. They only go up.
ALTER TABLE conv_members ADD COLUMN IF NOT EXISTS role          text        NOT NULL DEFAULT 'member';
ALTER TABLE conv_members ADD COLUMN IF NOT EXISTS joined_at     timestamptz NOT NULL DEFAULT now();
ALTER TABLE conv_members ADD COLUMN IF NOT EXISTS left_at       timestamptz;
ALTER TABLE conv_members ADD COLUMN IF NOT EXISTS delivered_id  bigint      NOT NULL DEFAULT 0;
ALTER TABLE conv_members ADD COLUMN IF NOT EXISTS read_id       bigint      NOT NULL DEFAULT 0;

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

-- The membership half of registration and the 1,000-member cap. Membership rows come from raw
-- SQL (internal/load, internal/sim, tests), not from one Go path, so the rule lives where every
-- insert passes. A BEFORE row trigger registers the user and the conversation (which
-- is what lets the FKs above hold), then enforces the cap:
--   - the conversation row is locked FOR UPDATE, so two joins to one conversation run one after
--     the other and the second counts the first. Lock order is users -> conversations everywhere
--     (store.register does the same), so the two can't deadlock on each other.
--   - active members OTHER than this row are counted, so re-saving an active member, or the seed
--     INSERT ... ON CONFLICT DO NOTHING that reruns on every migrate, never trips the cap.
--   - at 1,000 the insert (or the un-leave UPDATE) fails with check_violation / 'group_full'.
-- One function and one trigger, not two: Postgres fires same-event triggers in name order, and the
-- cap needs the conversation row to exist, so registration and the cap must be in one body.
-- On UPDATE the two inserts are no-ops (the rows exist) and only a re-activation is counted.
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
            WHERE conv_id = NEW.conv_id AND user_id <> NEW.user_id AND left_at IS NULL) >= 1000 THEN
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
    server_id   bigint      NOT NULL,
    user_id     text        NOT NULL REFERENCES users (user_id),
    react_key   text        NOT NULL,
    react_id    uuid        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (conv_id, server_id, user_id, react_key),
    FOREIGN KEY (conv_id, server_id)   REFERENCES messages (conv_id, server_id),
    FOREIGN KEY (react_id, react_key)  REFERENCES reacts (react_id, react_key)
);
-- Serves "count per react" for a message and "who reacted with this, oldest first" pages; the
-- primary key is ordered by user, which neither of those wants.
CREATE INDEX IF NOT EXISTS message_reactions_by_react
    ON message_reactions (conv_id, server_id, react_key, created_at, user_id);

-- Bumped by every reaction change on the message, so a client can tell its copy of the counts is old.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS reaction_revision bigint NOT NULL DEFAULT 0;
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'messages_reaction_revision_check' AND conrelid = 'messages'::regclass) THEN
        ALTER TABLE messages ADD CONSTRAINT messages_reaction_revision_check
            CHECK (reaction_revision >= 0);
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
--   - messages.reaction_revision is the message's rev: +1 per applied op (v2: every add, remove
--     and clear, so the sender's own entry always comes back through its queue), under the message
--     row's FOR UPDATE lock (the same lock recall takes, which keeps a react off a recalled message;
--     recall deletes the rows).
--   - reaction_changes (v2, below) keeps what each rev changed, for PUSH/PULL of 'react' entries.
ALTER TABLE message_reactions ADD COLUMN IF NOT EXISTS count int NOT NULL DEFAULT 1;
ALTER TABLE message_reactions ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'message_reactions_count_check' AND conrelid = 'message_reactions'::regclass) THEN
        ALTER TABLE message_reactions ADD CONSTRAINT message_reactions_count_check CHECK (count > 0);
    END IF;
END $$;

-- v2 sync (Snowflake + per-device queue, diagram "Send/sync/receipts v2"). The save writes the
-- message and one fanout_tasks row per device partition that has a target device, in ONE tx, like
-- the old outbox: "saved" and "must be delivered" stay one atomic fact. A fan-out worker on any
-- core then locks one fanout_partition row (FOR UPDATE SKIP LOCKED: the row lock is the fence, so
-- each partition has one appender at a time and a dead core's lock goes with its connection),
-- drains that partition's tasks in task_id order and appends one device_queue row per target
-- device (members' devices and the sender's other devices) with action_id = that device's
-- last_action_id + 1. One appender per device keeps action_id in commit order with no holes.
-- Reactions ride the same queue (kind 'react', rev = the reaction rev the entry announces).
-- Rows past the eviction window will be deleted and evicted_upto raised (step 5); a device that
-- PULLs from below it refills those chats from history instead. Today nothing is evicted.
CREATE TABLE IF NOT EXISTS fanout_partition (
    part int PRIMARY KEY CHECK (part >= 0)
);
-- 16 = queue.Partitions; the core refuses to start when the row count disagrees.
INSERT INTO fanout_partition SELECT g FROM generate_series(0, 15) AS g ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS fanout_tasks (
    task_id    bigserial   PRIMARY KEY,
    part       int         NOT NULL REFERENCES fanout_partition (part),
    conv_id    bigint      NOT NULL,
    server_id  bigint      NOT NULL,
    kind       text        NOT NULL CHECK (kind IN ('msg', 'react')),
    rev        bigint      CHECK ((kind = 'react') = (rev IS NOT NULL)),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fanout_tasks_part ON fanout_tasks (part, task_id);

-- The fan-out targets of a conversation are its members' devices, cached on every core next to the
-- member list. A device that is added or revoked NOTIFYs "members" with '*', which drops every
-- cached entry: a new device must become a target at once, or the messages sent meanwhile never
-- enter its queue. Device changes are rare (login, first HELLO, revoke), so this costs little.
-- The same trigger gives every new device its queue head, whichever path made the row (login, a
-- send, HELLO, raw SQL in load/sim), so the fan-out worker never meets a target without one.
CREATE OR REPLACE FUNCTION devices_notify() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO device_queue_head (user_id, device_id) VALUES (NEW.user_id, NEW.device_id)
        ON CONFLICT DO NOTHING;
    END IF;
    PERFORM pg_notify('members', '*');
    RETURN NULL;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS devices_notify ON devices;
CREATE TRIGGER devices_notify AFTER INSERT OR UPDATE OF revoked_at OR DELETE ON devices
    FOR EACH ROW EXECUTE FUNCTION devices_notify();

CREATE TABLE IF NOT EXISTS device_queue_head (
    user_id        text   NOT NULL,
    device_id      text   NOT NULL,
    last_action_id bigint NOT NULL DEFAULT 0 CHECK (last_action_id >= 0),
    evicted_upto   bigint NOT NULL DEFAULT 0 CHECK (evicted_upto >= 0 AND evicted_upto <= last_action_id),
    PRIMARY KEY (user_id, device_id)
);

CREATE TABLE IF NOT EXISTS device_queue (
    user_id    text        NOT NULL,
    device_id  text        NOT NULL,
    action_id  bigint      NOT NULL CHECK (action_id > 0),
    kind       text        NOT NULL CHECK (kind IN ('msg', 'react')),
    conv_id    bigint      NOT NULL,
    server_id  bigint      NOT NULL,  -- the message, or the message a react is on
    rev        bigint      CHECK ((kind = 'react') = (rev IS NOT NULL)),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, device_id, action_id)
);
CREATE INDEX IF NOT EXISTS device_queue_age ON device_queue (created_at);

-- What one reaction rev changed (diagram "Reaction Sequence v2"): a PUSH/PULL of a 'react' entry
-- carries it, with client_react_id so the reacting device can clear its overlay when its own entry
-- comes back. op: add / remove one react of the member, or clear all of them (count = the
-- member's count of react_key after the op; 0 for clear and react_key = ''). The unique key is the
-- dedupe: a resent client_react_id is answered with its first rev and writes nothing. The usage
-- ranking and the prune read this table too.
CREATE TABLE IF NOT EXISTS reaction_changes (
    conv_id         bigint      NOT NULL,
    server_id       bigint      NOT NULL,
    rev             bigint      NOT NULL CHECK (rev > 0),
    user_id         text        NOT NULL,
    device_id       text        NOT NULL,
    react_key       text        NOT NULL,
    op              text        NOT NULL CHECK (op IN ('add', 'remove', 'clear')),
    count           int         NOT NULL CHECK (count >= 0),
    client_react_id text        NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (conv_id, server_id, rev),
    FOREIGN KEY (conv_id, server_id) REFERENCES messages (conv_id, server_id),
    CHECK ((op = 'clear') = (react_key = '')),
    CHECK (op <> 'clear' OR count = 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS reaction_changes_dedupe ON reaction_changes (user_id, device_id, client_react_id);
CREATE INDEX IF NOT EXISTS reaction_changes_usage ON reaction_changes (user_id, created_at) WHERE op = 'add';
