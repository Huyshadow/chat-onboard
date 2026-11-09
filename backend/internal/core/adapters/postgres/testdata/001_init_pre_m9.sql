-- Conversation Log (artifact §2 node "Conversation Log", §2b.5).
-- One row per message, stored ONCE no matter how many members the group has.
-- PRIMARY KEY (conv_id, seq) is the same shape as Scylla's ((conv_id, bucket), seq):
-- every read is "messages of one conversation in seq order", a single index range scan.
CREATE TABLE IF NOT EXISTS messages (
    conv_id       bigint      NOT NULL,
    seq           bigint      NOT NULL,
    server_msg_id uuid        NOT NULL,
    sender_user   text        NOT NULL,
    sender_device text        NOT NULL,
    client_msg_id text        NOT NULL,
    body          text        NOT NULL,
    epoch         bigint      NOT NULL,  -- which Sequencer lease wrote this row (audit for fencing)
    created_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (conv_id, seq)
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
    seq        bigint      NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (conv_id, seq)
);

-- Per-device sequence (ZL-M2). Lets the server refuse a message whose predecessor from the same
-- device hasn't committed yet, so clients can pipeline sends without reordering. 0 = legacy.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS dev_seq bigint NOT NULL DEFAULT 0;

-- Incarnation: a random id per client state file. dev_seq counts within one incarnation, so a
-- device that lost its state starts a fresh count at 1 instead of colliding with its old one.
-- (Without it, a reset client's in-flight message could match the server's counter by chance
-- and commit ahead of messages typed before it: review 2, finding #1.)
ALTER TABLE messages ADD COLUMN IF NOT EXISTS inc text NOT NULL DEFAULT '';

-- UNIQUE is the database-level backstop for ordering: even if two owners both pass the
-- dev_seq check during a handover, two messages can't share one number.
DROP INDEX IF EXISTS messages_dev_seq;
CREATE UNIQUE INDEX IF NOT EXISTS messages_dev_seq_u
    ON messages (sender_user, sender_device, inc, conv_id, dev_seq) WHERE dev_seq > 0;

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

-- Recall (ZL-M4). A recall is a row of its own (kind 'recall', ref_seq = the recalled seq), so
-- it is ordered, deduped and fanned out like any message. The original keeps its seq and
-- server_msg_id but loses body and attachment; recalled_at says it happened.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS kind        text        NOT NULL DEFAULT 'msg';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS ref_seq     bigint;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS recalled_at timestamptz;

-- Database backstop for "a message is recalled at most once", like messages_dev_seq_u for
-- ordering: the row lock in store.Append is the normal guard, this catches an owner handover.
CREATE UNIQUE INDEX IF NOT EXISTS messages_recall_once
    ON messages (conv_id, ref_seq) WHERE kind = 'recall';

-- Kafka bus (ZL-M5). part = the sequencer/Kafka partition of the row (16 = sequencer.Partitions),
-- so the pump that owns partition p reads its rows through an index instead of scanning the
-- whole outbox. GENERATED: nothing can write a part that disagrees with conv_id.
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS part smallint
    GENERATED ALWAYS AS ((conv_id % 16)::smallint) STORED;
CREATE INDEX IF NOT EXISTS outbox_part ON outbox (part, conv_id, seq);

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
