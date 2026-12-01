package postgres

import (
	"context"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/jackc/pgx/v5"
)

// SaveCursors max-merges a batch of cursors into conv_members in one statement (ZL-M9 RC-15).
// Redis answers the live receipts; this is the copy that survives a Redis flush or failover, and
// what the SYNC snapshot falls back to.
//
// GREATEST is what keeps conv_members_receipt_check (read_id <= delivered_id) safe whatever
// order READ and DELIVERED arrive in: delivered is raised to at least the read cursor, and a
// late, older batch can never lower anything. A cursor for someone with no row (they were
// removed, or never joined) matches nothing and is dropped; one stale entry must not fail the
// whole batch.
func (p *Pool) SaveCursors(ctx context.Context, cs []chat.ReceiptState) error {
	if len(cs) == 0 {
		return nil
	}
	convs := make([]int64, len(cs))
	users := make([]string, len(cs))
	delivered := make([]int64, len(cs))
	read := make([]int64, len(cs))
	readAt := make([]int64, len(cs))
	for i, c := range cs {
		convs[i], users[i], delivered[i], read[i], readAt[i] = c.ConvID, c.User, c.DeliveredID, c.ReadID, c.ReadAt
	}
	// read_at (v1/3) only goes up too; 0 means "not known" and leaves it.
	_, err := p.pgx.Exec(ctx, `
		UPDATE conv_members m
		   SET delivered_id = GREATEST(m.delivered_id, k.d, k.r), read_id = GREATEST(m.read_id, k.r),
		       read_at = GREATEST(m.read_at, CASE WHEN k.t > 0 THEN to_timestamp(k.t / 1000.0) END)
		  FROM unnest($1::bigint[], $2::text[], $3::bigint[], $4::bigint[], $5::bigint[]) AS k(conv_id, user_id, d, r, t)
		 WHERE m.conv_id = k.conv_id AND m.user_id = k.user_id`,
		convs, users, delivered, read, readAt)
	return err
}

// Receipts lists the stored cursors of conv's active members, sorted by user: the SYNC
// snapshot when Redis has none. Members who left are not listed (they lost access, like
// IsMember and Members), and neither are members with nothing delivered or read yet.
func (p *Pool) Receipts(ctx context.Context, conv int64) ([]chat.ReceiptState, error) {
	rows, err := p.pgx.Query(ctx, `
		SELECT user_id, delivered_id, read_id, COALESCE(floor(extract(epoch FROM read_at) * 1000)::bigint, 0) FROM conv_members
		 WHERE conv_id = $1 AND left_at IS NULL AND (delivered_id > 0 OR read_id > 0)
		 ORDER BY user_id`, conv)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (chat.ReceiptState, error) {
		r := chat.ReceiptState{ConvID: conv}
		err := row.Scan(&r.User, &r.DeliveredID, &r.ReadID, &r.ReadAt)
		return r, err
	})
}

// ReceiptsMany is Receipts for several conversations in one query, keyed by conversation (absent:
// no stored cursors): the durable fallback of a getDifference page's receipt state.
func (p *Pool) ReceiptsMany(ctx context.Context, convs []int64) (map[int64][]chat.ReceiptState, error) {
	out := map[int64][]chat.ReceiptState{}
	if len(convs) == 0 {
		return out, nil
	}
	rows, err := p.pgx.Query(ctx, `
		SELECT conv_id, user_id, delivered_id, read_id, COALESCE(floor(extract(epoch FROM read_at) * 1000)::bigint, 0) FROM conv_members
		 WHERE conv_id = ANY ($1) AND left_at IS NULL AND (delivered_id > 0 OR read_id > 0)
		 ORDER BY conv_id, user_id`, convs)
	if err != nil {
		return nil, err
	}
	all, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (chat.ReceiptState, error) {
		var r chat.ReceiptState
		err := row.Scan(&r.ConvID, &r.User, &r.DeliveredID, &r.ReadID, &r.ReadAt)
		return r, err
	})
	for _, r := range all {
		out[r.ConvID] = append(out[r.ConvID], r)
	}
	return out, err
}

// ActiveIn reports which of convs user is an active member of, in one query: the membership
// check a getDifference page makes for every conversation it touches.
func (p *Pool) ActiveIn(ctx context.Context, user string, convs []int64) (map[int64]bool, error) {
	out := map[int64]bool{}
	if len(convs) == 0 {
		return out, nil
	}
	rows, err := p.pgx.Query(ctx,
		`SELECT conv_id FROM conv_members WHERE user_id = $1 AND conv_id = ANY ($2) AND left_at IS NULL`, user, convs)
	if err != nil {
		return nil, err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	for _, c := range ids {
		out[c] = true
	}
	return out, err
}
