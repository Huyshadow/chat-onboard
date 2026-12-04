# DB change request: reactions SIGNAL + pull (protocol v10)

Date: 1 Dec 2026. Branch: `react-pull/1-server`. Migration file: `backend/migrations/002_react_pull.sql`
(embedded after `001_init.sql`; `chat migrate` runs both). Spec: `docs/superpowers/specs/2026-12-01-react-signal-pull-design.md` §4.

Why: reactions leave the pts log. The sender gets counts in the ACK; everyone else gets a small
`REACT_SIGNAL` and pulls counts by `reaction_rev`. Nothing about a reaction is written to
`user_updates` or `outbox` any more, so their react rows, kinds and the stored effect have no reader.

The migration is idempotent (guarded `DO` block, `IF EXISTS`, `IF NOT EXISTS`); running it twice
changes nothing. It is written and tested on the test database only.

## 1. user_updates: drop the react log rows and the two kinds

Why: getDifference no longer carries reactions, so `react` / `react_read` rows are dead weight and the
CHECK should refuse them. The rows must go first (the new CHECK cannot be added over them).

```sql
DELETE FROM user_updates WHERE kind IN ('react', 'react_read');
ALTER TABLE user_updates DROP CONSTRAINT user_updates_kind_check;
ALTER TABLE user_updates ADD CONSTRAINT user_updates_kind_v10_check
    CHECK (kind IN ('message', 'recall', 'read', 'conv', 'member_add', 'member_remove'));
```

(The migration looks the old constraint up by definition instead of by name.) Side effect: a user's
pts numbering gets holes where the deleted rows were. getDifference reads `pts > x` and does not need
contiguous numbers; retention pruning already leaves holes.

## 2. outbox: delete react rows

Why: a reaction has no outbox row now (the SIGNAL is best-effort); leftovers would be swept for a
fan-out the new code no longer does.

```sql
DELETE FROM outbox WHERE kind = 'react';
```

## 3. react_ops.effect: drop the column

Why: D4, the long-press effect (`big`) is not stored and not pulled; it is only copied into the
`REACT_SIGNAL` item.

```sql
ALTER TABLE react_ops DROP COLUMN IF EXISTS effect;
```

## 4. Index for latest_on_mine

Why: `latest_on_mine` is the newest `message_reactions.updated_at` over a chat's messages (the chat
list sorts by it).

```sql
CREATE INDEX IF NOT EXISTS message_reactions_by_user_time
    ON message_reactions (conv_id, message_seq, updated_at);
```

## 5. react_ops retention (7 days) - not in this migration

Why: the react log is `react_ops` (delta pulls read `created_at > since`; older than 7 days answers
`LOG_EXPIRED`). Dedupe beyond 7 days is not needed because the client gives up a pending op after 1 day.
The index `react_ops_conv (conv_id, created_at)` already exists. The prune is an hourly job in the core (`Frames.PruneReactLog`, batches of 5000, PR 1), so this migration has no DDL for it. The statement it runs:

```sql
DELETE FROM react_ops WHERE ctid IN (SELECT ctid FROM react_ops WHERE created_at < $1 LIMIT 5000);  -- $1 = now - 7 days, repeated until a batch is short
```

It scans react_ops by created_at without an index of its own (`react_ops_conv` starts with conv_id); once an hour that is acceptable, add `(created_at)` if the table gets big.

## 6. react_ops records an empty clear (migration 003)

Why: an empty clear (clearing an emoji I do not have) used to write no `react_ops` row, so a lost-ACK
resend was decided again and could clear the same emoji another device of mine added in between. It is
recorded now (status `ok`, rev 0) so the resend is a replay: it answers the current state and changes
nothing. That needs `rev = 0` to be legal and `(conv_id, server_id, rev)` unique for real revisions only.

```sql
ALTER TABLE react_ops DROP CONSTRAINT react_ops_rev_check;   -- looked up by definition in the migration
ALTER TABLE react_ops ADD CONSTRAINT react_ops_rev_v10_check CHECK (rev >= 0);
ALTER TABLE react_ops DROP CONSTRAINT react_ops_conv_id_server_id_rev_key;
CREATE UNIQUE INDEX react_ops_rev_unique ON react_ops (conv_id, server_id, rev) WHERE rev > 0;
```

File: `backend/migrations/003_react_empty_clear.sql` (guarded by the index name, idempotent). No data
changes. Written and tested on the test database only.

Not applied to the dev DB; waiting for approval (002 is applied; 003 is new).
