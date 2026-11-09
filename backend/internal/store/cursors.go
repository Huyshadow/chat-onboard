package store

import (
	"context"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/jackc/pgx/v5"
)

// Cursor is one member's receipt progress in one conversation: every message up to Delivered is
// on one of their devices, every one up to Read has been read. 0 means "no news" for that field.
type Cursor struct {
	ConvID    int64
	User      string
	Delivered int64
	Read      int64
}

// SaveCursors max-merges a batch of cursors into conv_members in one statement (ZL-M9 RC-15).
// Redis answers the live receipts; this is the copy that survives a Redis flush or failover, and
// what the SYNC snapshot falls back to.
//
// GREATEST is what keeps conv_members_receipt_check (read_seq <= delivered_seq) safe whatever
// order READ and DELIVERED arrive in: delivered is raised to at least the read cursor, and a
// late, older batch can never lower anything. A cursor for someone with no row (they were
// removed, or never joined) matches nothing and is dropped; one stale entry must not fail the
// whole batch.
func (s *Store) SaveCursors(ctx context.Context, cs []Cursor) error {
	if len(cs) == 0 {
		return nil
	}
	convs := make([]int64, len(cs))
	users := make([]string, len(cs))
	delivered := make([]int64, len(cs))
	read := make([]int64, len(cs))
	for i, c := range cs {
		convs[i], users[i], delivered[i], read[i] = c.ConvID, c.User, c.Delivered, c.Read
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE conv_members m
		   SET delivered_seq = GREATEST(m.delivered_seq, k.d, k.r), read_seq = GREATEST(m.read_seq, k.r)
		  FROM unnest($1::bigint[], $2::text[], $3::bigint[], $4::bigint[]) AS k(conv_id, user_id, d, r)
		 WHERE m.conv_id = k.conv_id AND m.user_id = k.user_id`,
		convs, users, delivered, read)
	return err
}

// Receipts lists the stored cursors of conv's active members, sorted by user: the SYNC
// snapshot when Redis has none. Members who left are not listed (they lost access, like
// IsMember and Members), and neither are members with nothing delivered or read yet.
func (s *Store) Receipts(ctx context.Context, conv int64) ([]proto.ReceiptMsg, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT user_id, delivered_seq, read_seq FROM conv_members
		 WHERE conv_id = $1 AND left_at IS NULL AND (delivered_seq > 0 OR read_seq > 0)
		 ORDER BY user_id`, conv)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (proto.ReceiptMsg, error) {
		r := proto.ReceiptMsg{ConvID: conv}
		err := row.Scan(&r.User, &r.DeliveredSeq, &r.ReadSeq)
		return r, err
	})
}
