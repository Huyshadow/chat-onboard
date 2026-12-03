-- React log, step 3b: a prune watermark per chat (spec docs/superpowers/specs/2026-12-03-react-log-design.md,
-- "Server": RESYNC_REQUIRED). The log read has to tell a client "rows you never read were pruned" from "you
-- never read anything". The seq is a global number, so the first row of a chat is not seq 1 and the table
-- alone cannot say which it is. conversations.react_pruned_seq is the newest react_ops id the retention
-- job ever deleted for the chat (0: it never deleted one), moved up by the prune in the same statement as
-- the delete. A reader whose cursor is below it has lost rows (RESYNC_REQUIRED); one at or above it has not.
-- Additive and idempotent like 001-004: the guard is IF NOT EXISTS.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS react_pruned_seq bigint NOT NULL DEFAULT 0;
