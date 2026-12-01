-- Reactions SIGNAL + pull, ruling on the empty clear (protocol v10; spec §4).
-- A clear that removes nothing is answered OK at the message's current rev and moves nothing, but its
-- op is recorded in react_ops like any other, so a lost-ACK resend is a replay (current state) and
-- cannot clear an emoji another device of the same user added in between. Such a row has status 'ok'
-- and rev 0 ("no revision of its own"), so:
--   - rev may be 0 (was > 0);
--   - (conv_id, server_id, rev) stays unique for the real revisions only (rev > 0): many empty
--     clears of one message are all at rev 0.
-- Idempotent: the guard is the partial unique index's name; a rerun is a no-op. Written and tested on
-- the test database only (a DB change request, see research_notes/2026-12-01-react-pull-db-change-request.md).
DO $$
DECLARE old text;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_indexes
                   WHERE schemaname = current_schema() AND indexname = 'react_ops_rev_unique') THEN
        FOR old IN SELECT conname FROM pg_constraint
                    WHERE conrelid = 'react_ops'::regclass
                      AND ((contype = 'c' AND pg_get_constraintdef(oid) LIKE '%(rev > 0)%')
                        OR (contype = 'u' AND pg_get_constraintdef(oid) = 'UNIQUE (conv_id, server_id, rev)')) LOOP
            EXECUTE format('ALTER TABLE react_ops DROP CONSTRAINT %I', old);
        END LOOP;
        ALTER TABLE react_ops ADD CONSTRAINT react_ops_rev_v10_check CHECK (rev >= 0);
        CREATE UNIQUE INDEX react_ops_rev_unique ON react_ops (conv_id, server_id, rev) WHERE rev > 0;
    END IF;
END $$;
