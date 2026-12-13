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
//  2. the chat's prune watermark (conversations.react_pruned_seq, migration 005): the newest id retention
//     ever deleted for it, 0 if it never did. A since below a nonzero watermark has lost rows:
//     LogStatusResync with log_start_seq = watermark + 1 and the newest row, and no page. A since of 0 on
//     a chat that was never pruned is an ordinary read (the seq is global, so the first row of a chat
//     is not 1, and only the watermark can say "pruned" from "never read");
//  3. the page is the ok rows with id > since in id order, plus ONE more row to learn whether the page
//     was cut (More) without a second query.
//
// Why the page is filtered by txid, and why that is exact. A row becomes visible at COMMIT, not when it is
// written, so a transaction that wrote a row earlier can commit after one that wrote later. A reader that
// returned the later row and moved its cursor past the earlier one would never see it. So the page holds
// only rows whose txid is below pg_snapshot_xmin(pg_current_snapshot()), the oldest transaction still
// running: nothing from a transaction below that horizon can still appear, and a row at or above it is
// held back until the horizon moves on (a few milliseconds for a tap). That alone is not enough if the
// seq order and the xid order differ (a transaction with a lower xid but higher ids, committing first,
// would still be passed by a cursor): so a row's id is txid * 4096 + its ordinal in the transaction (see
// opWriter), which makes the seq order the xid order. Then a row that appears later always has a higher seq
// than everything already returned. The cursor follows the rule that completes it: LastSeq is the seq of
// the last row RETURNED, and with no row returned it is `since`, never a number past a held row.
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
	var pruned int64 // the chat's prune watermark: 0, it never lost a row
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM conv_members WHERE conv_id = $1 AND user_id = $2 AND left_at IS NULL),
		        COALESCE((SELECT react_pruned_seq FROM conversations WHERE conv_id = $1), 0)`,
		conv, user).Scan(&member, &pruned); err != nil {
		return reaction.LogPage{}, fmt.Errorf("log member: %w", err)
	}
	if !member {
		return reaction.LogPage{Status: reaction.LogStatusForbidden}, nil
	}

	if pruned > 0 && since < pruned {
		// Rows after since were pruned. last_seq is the newest row the reader may take as read (visible
		// and not held); with none it is the watermark, the last row before the log.
		end := pruned
		switch err := tx.QueryRow(ctx,
			`SELECT id FROM react_ops
			  WHERE conv_id = $1 AND status = 'ok' AND txid < pg_snapshot_xmin(pg_current_snapshot())
			  ORDER BY id DESC LIMIT 1`, conv).Scan(&end); err {
		case nil, pgx.ErrNoRows:
		default:
			return reaction.LogPage{}, fmt.Errorf("log end: %w", err)
		}
		return reaction.LogPage{Status: reaction.LogStatusResync, LogStartSeq: pruned + 1, LastSeq: end}, tx.Commit(ctx)
	}

	rows, err := tx.Query(ctx,
		`SELECT id, server_id, user_id, COALESCE(react_key, ''), op, COALESCE(count, 0), created_at, device_id, client_react_id FROM react_ops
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
		if err := rows.Scan(&r.Seq, &r.ServerID, &r.User, &r.Key, &op, &amount, &at, &r.Device, &r.ClientReactID); err != nil {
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
	// log_start_seq: the oldest seq the log keeps. After a prune that is the row after the watermark; for a
	// chat never pruned it is its first row, and with no rows at all nothing is older than last_seq + 1.
	switch {
	case pruned > 0:
		page.LogStartSeq = pruned + 1
	default:
		var first int64
		switch err := tx.QueryRow(ctx,
			`SELECT id FROM react_ops WHERE conv_id = $1 AND status = 'ok' ORDER BY id LIMIT 1`, conv).Scan(&first); err {
		case nil:
			page.LogStartSeq = first
		case pgx.ErrNoRows:
			page.LogStartSeq = page.LastSeq + 1
		default:
			return reaction.LogPage{}, fmt.Errorf("log start: %w", err)
		}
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

// OldestXactMs is how long the oldest transaction that holds an xid has been open, in ms (0 when none):
// the pg_oldest_xact_ms gauge on /debug/vars. A log read returns only rows below pg_snapshot_xmin, the
// oldest such transaction in the whole cluster, so while one stays open every reaction committed after it
// is held back from every reader, whatever that transaction does. A high value is the first thing to
// read when reactions stop arriving but REACT is ACKed. pg_stat_activity shows other roles' sessions only
// to a role with pg_read_all_stats (or a superuser): without it the gauge sees only this role's sessions.
func (p *Pool) OldestXactMs(ctx context.Context) (int64, error) {
	var ms int64
	err := p.pgx.QueryRow(ctx,
		`SELECT COALESCE((EXTRACT(EPOCH FROM clock_timestamp() - min(xact_start)) * 1000)::bigint, 0)
		   FROM pg_stat_activity WHERE backend_xid IS NOT NULL AND pid <> pg_backend_pid()`).Scan(&ms)
	return ms, err
}
