package postgres

import (
	"context"
	"fmt"
	"time"

	"github.com/huydang/backend/internal/domain/reaction"
)

// PruneReactLog deletes at most limit react_ops rows written before `before` and returns how many
// went, with the chats whose watermark it set and the highest one (reaction.Pruned, for the
// react_log.retention line). react_ops is the react log: Log serves a chat's rows from the last 7 days, and a cursor older
// than the oldest row left is answered RESYNC_REQUIRED, so older rows have no reader. Dedupe past the
// retention is not needed either: a client gives up a pending op after 1 day, long before a resend of
// it could reach a pruned row.
//
// The delete also moves each chat's prune watermark (conversations.react_pruned_seq, migration 005) to the
// newest id it removed: that number is what Log compares a client's cursor with.
//
// The delete is batched (the caller loops until a batch comes back short) so one hourly run never
// holds a long lock on a big table. Which rows of a batch go does not matter, every row older
// than `before` is due. Safe to run on every core at once: two deletes of the same row are
// one delete.
func (f *Frames) PruneReactLog(ctx context.Context, before time.Time, limit int) (reaction.Pruned, error) {
	var out reaction.Pruned
	if limit <= 0 {
		return out, nil
	}
	// ONE statement, so the delete and the watermark are one transaction: a reader never sees rows gone
	// with the watermark still low (it would then return a page that silently misses them). The watermark
	// is the newest id deleted per chat, kept with greatest() so it never goes down, and written with an
	// upsert so a chat whose conversations row is missing still gets one. The answer is read from del and
	// mark, the same rows the upsert used.
	if err := f.p.pgx.QueryRow(ctx,
		`WITH del AS (
		    DELETE FROM react_ops WHERE ctid IN (SELECT ctid FROM react_ops WHERE created_at < $1 LIMIT $2)
		    RETURNING conv_id, id),
		 mark AS (
		    SELECT conv_id, max(id) AS id FROM del GROUP BY conv_id),
		 bump AS (
		    INSERT INTO conversations (conv_id, react_pruned_seq) SELECT conv_id, id FROM mark
		    ON CONFLICT (conv_id) DO UPDATE SET react_pruned_seq = greatest(conversations.react_pruned_seq, EXCLUDED.react_pruned_seq))
		 SELECT (SELECT count(*) FROM del),
		        COALESCE((SELECT array_agg(conv_id ORDER BY conv_id) FROM mark), '{}'),
		        COALESCE((SELECT max(id) FROM mark), 0)`, before, limit).Scan(&out.Rows, &out.Convs, &out.MaxSeq); err != nil {
		return reaction.Pruned{}, fmt.Errorf("prune react log: %w", err)
	}
	return out, nil
}
