package postgres

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/jackc/pgx/v5"
)

// Log implements appreaction.FrameStore: the answer of GET /reacts/log for user, the rows of one chat's
// react log after `since`, at most limit of them.
//
// The whole read is ONE read-only transaction at REPEATABLE READ. The isolation is not for the rows (each
// statement would be consistent alone); it is so that every statement below shares ONE snapshot: the log's
// start, its end and the page are all as of the same moment, and pg_snapshot_xmin names the same
// transaction in each of them. In order:
//
//  1. the caller must be an active member, else LogStatusForbidden and nothing else is read;
//  2. the log's start is the oldest ok row the chat still has (retention deletes from the old end). A
//     since older than the row before it has lost rows: LogStatusResync with that start and the newest
//     row, and no page;
//  3. the page is the ok rows with id > since in id order, plus ONE more row to learn whether the page
//     was cut (More) without a second query.
//
// Why the page is filtered by txid. A row's id comes from a sequence at INSERT time but the row only
// becomes visible at COMMIT, so a row with a LOWER id can commit AFTER a row with a higher one. A reader
// that returned the higher row and moved its cursor past the lower one would never see it. So the page
// holds only rows whose txid is below pg_snapshot_xmin(pg_current_snapshot()), the oldest transaction
// still running: nothing below that can still appear. A row at or above it is held back until the
// transaction that holds the horizon back ends, which is a few milliseconds for a tap. The cursor then
// follows the rule that makes the hold-back safe: LastSeq is the seq of the last row RETURNED, and with
// no row returned it is `since`, never a number past a row that was held back.
//
// react.pull_held_by_xmin (debug) says when rows after since were visible to this snapshot and still
// held back. Finding out costs one more query, made only when the page came back short (a full page
// proves nothing was held at its end) and only when debug logging is on.
func (f *Frames) Log(ctx context.Context, user string, conv, since int64, limit int) (reaction.LogPage, error) {
	tx, err := f.p.pgx.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return reaction.LogPage{}, err
	}
	defer tx.Rollback(ctx)

	var member bool
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM conv_members WHERE conv_id = $1 AND user_id = $2 AND left_at IS NULL)`,
		conv, user).Scan(&member); err != nil {
		return reaction.LogPage{}, fmt.Errorf("log member: %w", err)
	}
	if !member {
		return reaction.LogPage{Status: reaction.LogStatusForbidden}, nil
	}

	var start int64 // 0: the chat has no log rows
	switch err := tx.QueryRow(ctx,
		`SELECT id FROM react_ops WHERE conv_id = $1 AND status = 'ok' ORDER BY id LIMIT 1`, conv).Scan(&start); err {
	case nil, pgx.ErrNoRows:
	default:
		return reaction.LogPage{}, fmt.Errorf("log start: %w", err)
	}

	if start != 0 && since < start-1 {
		// Rows between since and start were pruned. last_seq is the newest row the reader may take as
		// read (visible and not held); with none it is start-1, the row before the log: a held row has
		// an id of start or more, so the number is never past one.
		end := start - 1
		switch err := tx.QueryRow(ctx,
			`SELECT id FROM react_ops
			  WHERE conv_id = $1 AND status = 'ok' AND txid < pg_snapshot_xmin(pg_current_snapshot())
			  ORDER BY id DESC LIMIT 1`, conv).Scan(&end); err {
		case nil, pgx.ErrNoRows:
		default:
			return reaction.LogPage{}, fmt.Errorf("log end: %w", err)
		}
		return reaction.LogPage{Status: reaction.LogStatusResync, LogStartSeq: start, LastSeq: end}, tx.Commit(ctx)
	}

	rows, err := tx.Query(ctx,
		`SELECT id, server_id, user_id, COALESCE(react_key, ''), op, COALESCE(count, 0), created_at FROM react_ops
		  WHERE conv_id = $1 AND id > $2 AND status = 'ok' AND txid < pg_snapshot_xmin(pg_current_snapshot())
		  ORDER BY id LIMIT $3`, conv, since, limit+1)
	if err != nil {
		return reaction.LogPage{}, fmt.Errorf("log rows: %w", err)
	}
	page := reaction.LogPage{LastSeq: since}
	for rows.Next() {
		var r reaction.LogRow
		var op string
		var amount int32
		var at time.Time
		if err := rows.Scan(&r.Seq, &r.ServerID, &r.User, &r.Key, &op, &amount, &at); err != nil {
			rows.Close()
			return reaction.LogPage{}, err
		}
		r.Op, r.Amount, r.At = opKindOf(op), int64(amount), at
		page.Rows = append(page.Rows, r)
	}
	if err := rows.Err(); err != nil {
		return reaction.LogPage{}, err
	}
	if short := len(page.Rows) <= limit; !short {
		page.More = true
		page.Rows = page.Rows[:limit]
	} else if slog.Default().Enabled(ctx, slog.LevelDebug) {
		var held int
		if err := tx.QueryRow(ctx,
			`SELECT count(*) FROM react_ops
			  WHERE conv_id = $1 AND id > $2 AND status = 'ok' AND txid >= pg_snapshot_xmin(pg_current_snapshot())`,
			conv, since).Scan(&held); err != nil {
			return reaction.LogPage{}, fmt.Errorf("log held: %w", err)
		}
		if held > 0 {
			slog.DebugContext(ctx, "react.pull_held_by_xmin", "conv", conv, "since", since, "held", held)
		}
	}
	if n := len(page.Rows); n > 0 {
		page.LastSeq = page.Rows[n-1].Seq
	}
	page.LogStartSeq = start
	if start == 0 {
		page.LogStartSeq = page.LastSeq + 1 // an empty log keeps nothing: no cursor is older than it
	}
	return page, tx.Commit(ctx)
}

// opKindOf maps react_ops.op to the domain's kind (the column's CHECK allows only these two).
func opKindOf(op string) reaction.OpKind {
	if op == "clear" {
		return reaction.OpClear
	}
	return reaction.OpAdd
}
