package postgres

import (
	"context"
	"math"
	"slices"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/jackc/pgx/v5"
)

var _ interface {
	Range(ctx context.Context, convID, fromSeq int64, limit int) ([]chat.Message, error)
} = (*Messages)(nil)

// Range returns up to limit messages of conv with seq > fromSeq, oldest first: the read
// behind SYNC (edge ⑭). It touches exactly one conversation's index range, never a scan.
//
// Reactions are pulled from react_ops independently; history and getDifference carry only message
// state, so a long reaction history never makes the message read proportional to its row count.
func (s *Messages) Range(ctx context.Context, convID, fromSeq int64, limit int) ([]chat.Message, error) {
	return queryFullMessages(ctx, s.p.pgx,
		`WHERE conv_id = $1 AND server_id > $2 ORDER BY server_id LIMIT $3`, convID, fromSeq, limit)
}

// History returns up to limit messages of conv with server_id < before (the newest when before is
// 0), oldest first, each with its reacts like Range (v1 GET /history, spec §10 F8).
// One backward index range scan on the primary key.
func (s *Messages) History(ctx context.Context, convID, before int64, limit int) ([]chat.Message, error) {
	if before <= 0 {
		before = math.MaxInt64
	}
	msgs, err := queryFullMessages(ctx, s.p.pgx,
		`WHERE conv_id = $1 AND server_id < $2 ORDER BY server_id DESC LIMIT $3`, convID, before, limit)
	slices.Reverse(msgs)
	return msgs, err
}

// querier is what a pool and a transaction share, so a query helper can run in either.
type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// queryFullMessages selects messages (msgColumns). tail is the WHERE / ORDER BY / LIMIT over messages.
func queryFullMessages(ctx context.Context, q querier, tail string, args ...any) ([]chat.Message, error) {
	rows, err := q.Query(ctx,
		`SELECT `+msgColumns+` FROM messages `+tail, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (chat.Message, error) {
		return scanMessage(r)
	})
}

// SendersIn lists, sorted, who sent normal messages in (from, to] of conv, other than except:
// the only people a receipt for that range concerns (spec decision 16). Recall rows are left
// out; the recalled original still counts, its sender may want to know it was seen before.
// One range scan on the primary key.
func (s *Messages) SendersIn(ctx context.Context, convID, from, to int64, except string) ([]string, error) {
	rows, err := s.p.pgx.Query(ctx,
		`SELECT DISTINCT sender_user FROM messages
		  WHERE conv_id = $1 AND server_id > $2 AND server_id <= $3 AND kind = 'msg' AND sender_user <> $4
		  ORDER BY sender_user`, convID, from, to, except)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}
