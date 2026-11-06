package postgres

import (
	"context"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/jackc/pgx/v5"
)

var _ interface {
	Range(ctx context.Context, convID, fromSeq int64, limit int) ([]chat.Message, error)
} = (*Messages)(nil)

// Range returns up to limit messages of conv with seq > fromSeq, oldest first: the read
// behind SYNC (edge ⑭). It touches exactly one conversation's index range, never a scan.
func (s *Messages) Range(ctx context.Context, convID, fromSeq int64, limit int) ([]chat.Message, error) {
	rows, err := s.p.pgx.Query(ctx,
		`SELECT `+msgColumns+` FROM messages WHERE conv_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`,
		convID, fromSeq, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (chat.Message, error) { return scanMessage(r) })
}

// SendersIn lists, sorted, who sent normal messages in (from, to] of conv, other than except:
// the only people a receipt for that range concerns (spec decision 16). Recall rows are left
// out; the recalled original still counts, its sender may want to know it was seen before.
// One range scan on the primary key.
func (s *Messages) SendersIn(ctx context.Context, convID, from, to int64, except string) ([]string, error) {
	rows, err := s.p.pgx.Query(ctx,
		`SELECT DISTINCT sender_user FROM messages
		  WHERE conv_id = $1 AND seq > $2 AND seq <= $3 AND kind = 'msg' AND sender_user <> $4
		  ORDER BY sender_user`, convID, from, to, except)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}
