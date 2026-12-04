-- Reactions as an append-only log (spec docs/superpowers/specs/2026-12-03-react-log-design.md, §Postgres).
-- Until now a reaction was a counter: each tap bumped messages.reaction_revision under the message
-- row's lock and a client pulled "the counts as of rev N". A hot message made that one row the
-- bottleneck. The log turns it around: react_ops (already one row per tap, with its dedupe key)
-- becomes THE record, a client pulls "the rows after seq N", and counts are summed on the client.
-- This file is the additive half only: nothing is dropped except the one CHECK that forbids the
-- new shape, so the old code keeps working until the later tasks stop using it. The old columns
-- and tables (reaction_revision, message_reactions, UNIQUE rev) go in a final migration, once no
-- reader is left. Idempotent like 001-003: every step is guarded, so a rerun is a no-op.
--
-- 1. react_ops.id is the log's seq. A bigserial is a global sequence, so the numbers of ONE chat are
--    increasing but have holes (other chats took the numbers in between); a client only needs
--    "greater than the last seq I applied". Existing rows get ids in created_at order (the tie
--    break is the primary key, so the backfill is deterministic), then the column is NOT NULL and
--    UNIQUE with its sequence default. The guard is the column: once it exists nothing here reruns.
--    Spelled out instead of `ADD COLUMN id bigserial` because that numbers old rows in physical
--    order, not time order.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = current_schema() AND table_name = 'react_ops' AND column_name = 'id') THEN
        ALTER TABLE react_ops ADD COLUMN id bigint;
        CREATE SEQUENCE IF NOT EXISTS react_ops_id_seq AS bigint;
        UPDATE react_ops r SET id = o.n
          FROM (SELECT user_id, device_id, client_react_id,
                       row_number() OVER (ORDER BY created_at, user_id, device_id, client_react_id) AS n
                  FROM react_ops) o
         WHERE (r.user_id, r.device_id, r.client_react_id) = (o.user_id, o.device_id, o.client_react_id);
        -- Next id = max + 1; an empty table starts at 1 (setval's third argument says whether the
        -- value was already handed out).
        PERFORM setval('react_ops_id_seq', COALESCE(max(id), 1), max(id) IS NOT NULL) FROM react_ops;
        ALTER TABLE react_ops ALTER COLUMN id SET DEFAULT nextval('react_ops_id_seq');
        ALTER SEQUENCE react_ops_id_seq OWNED BY react_ops.id;
        ALTER TABLE react_ops ALTER COLUMN id SET NOT NULL;
        ALTER TABLE react_ops ADD CONSTRAINT react_ops_id_key UNIQUE (id);
    END IF;
END $$;

-- 2. react_ops.txid is the transaction that wrote the row. A sequence hands out ids at INSERT, not at
--    COMMIT, so a row with a lower id can become visible after a row with a higher one. A reader
--    that advanced its cursor past such a gap would never see the late row; so the pull only reads
--    rows whose txid is below the oldest transaction still running (pg_snapshot_xmin), where no
--    late row can appear any more. Rows that exist before this migration all get the migration's
--    own txid; they are long committed, so they are visible to every later snapshot.
ALTER TABLE react_ops ADD COLUMN IF NOT EXISTS txid xid8 NOT NULL DEFAULT pg_current_xact_id();

-- 3. The two reads of the log: a chat in seq order (the pull), and one user's rows on one message
--    (the clear: "my adds since my last clear of this emoji").
CREATE INDEX IF NOT EXISTS react_ops_conv_id ON react_ops (conv_id, id);
CREATE INDEX IF NOT EXISTS react_ops_user_msg ON react_ops (conv_id, server_id, user_id, id);

-- 4. Log rows have no per-message revision: an ok row is written with rev NULL. 001 tied the two
--    together with CHECK ((status = 'ok') = (rev IS NOT NULL)); the "ok needs a rev" half goes now.
--    The "a rejected row has no rev" half is kept as its own, smaller check (a refused op never
--    moved a revision, so a rev on it is a bug). The old CHECK's name was generated, so it is found
--    by its definition like 003 does. The rest stays: rev >= 0 (react_ops_rev_v10_check) and the
--    partial unique index react_ops_rev_unique (rev > 0) only constrain rows that carry a rev, so
--    the old write path and the new one can coexist.
DO $$
DECLARE old text;
BEGIN
    FOR old IN SELECT conname FROM pg_constraint
                WHERE conrelid = 'react_ops'::regclass AND contype = 'c'
                  AND pg_get_constraintdef(oid) LIKE '%rev IS NOT NULL%' LOOP
        EXECUTE format('ALTER TABLE react_ops DROP CONSTRAINT %I', old);
    END LOOP;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'react_ops_rejected_no_rev' AND conrelid = 'react_ops'::regclass) THEN
        ALTER TABLE react_ops ADD CONSTRAINT react_ops_rejected_no_rev CHECK (status = 'ok' OR rev IS NULL);
    END IF;
END $$;
