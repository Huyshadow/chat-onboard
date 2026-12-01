-- Reactions: SIGNAL + pull (protocol v10; spec docs/superpowers/specs/2026-12-01-react-signal-pull-design.md §4).
-- Reactions leave the pts log. The sender gets counts in the ACK, everyone else a small REACT_SIGNAL
-- and pulls the current counts by reaction_rev, so nothing about a reaction is written to
-- user_updates or the outbox any more, and react_ops stops keeping the long-press effect (the
-- effect only rides on the SIGNAL). Idempotent like 001: every step is guarded, so a rerun is a no-op.

-- 1. user_updates.kind loses react and react_read. The old rows go first (the CHECK cannot be added
--    over them). The guard is the new constraint's name, so a rerun does not touch the table.
--    Deleting log rows leaves holes in a user's pts numbering; getDifference reads `pts > x` and
--    never needs the numbers to be contiguous (retention pruning already leaves holes).
DO $$
DECLARE old text;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'user_updates_kind_v10_check' AND conrelid = 'user_updates'::regclass) THEN
        DELETE FROM user_updates WHERE kind IN ('react', 'react_read');
        FOR old IN SELECT conname FROM pg_constraint
                    WHERE conrelid = 'user_updates'::regclass AND contype = 'c'
                      AND pg_get_constraintdef(oid) LIKE '%kind%' LOOP
            EXECUTE format('ALTER TABLE user_updates DROP CONSTRAINT %I', old);
        END LOOP;
        ALTER TABLE user_updates ADD CONSTRAINT user_updates_kind_v10_check
            CHECK (kind IN ('message', 'recall', 'read', 'conv', 'member_add', 'member_remove'));
    END IF;
END $$;

-- 2. Outbox rows of kind react were "this tap may still need fan-out"; a reaction has no outbox
--    row now (the SIGNAL is best-effort), so the leftovers go. A rerun finds none.
DELETE FROM outbox WHERE kind = 'react';

-- 3. react_ops.effect: the effect is not stored (D4); it is copied into the SIGNAL only.
ALTER TABLE react_ops DROP COLUMN IF EXISTS effect;

-- 4. "latest reaction on my messages" (latest_on_mine in the pull answer) reads the newest
--    message_reactions.updated_at over a chat's messages.
CREATE INDEX IF NOT EXISTS message_reactions_by_user_time ON message_reactions (conv_id, message_seq, updated_at);
