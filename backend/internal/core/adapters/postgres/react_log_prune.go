package postgres

import (
	"context"
	"fmt"
	"time"
)

// PruneReactLog deletes at most limit react_ops rows written before `before` and returns how many
// went. react_ops is the react log: Log serves a chat's rows from the last 7 days, and a cursor older
// than the oldest row left is answered RESYNC_REQUIRED, so older rows have no reader. Dedupe past the
// retention is not needed either: a client gives up a pending op after 1 day, long before a resend of
// it could reach a pruned row.
//
// The delete is batched (the caller loops until a batch comes back short) so one hourly run never
// holds a long lock on a big table. Which rows of a batch go does not matter, every row older
// than `before` is due. Safe to run on every core at once: two deletes of the same row are
// one delete.
func (f *Frames) PruneReactLog(ctx context.Context, before time.Time, limit int) (int64, error) {
	if limit <= 0 {
		return 0, nil
	}
	tag, err := f.p.pgx.Exec(ctx,
		`DELETE FROM react_ops WHERE ctid IN (SELECT ctid FROM react_ops WHERE created_at < $1 LIMIT $2)`, before, limit)
	if err != nil {
		return 0, fmt.Errorf("prune react log: %w", err)
	}
	return tag.RowsAffected(), nil
}
