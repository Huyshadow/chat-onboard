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
// Each message also carries (MR-1) its message_created event_seq and its reacts, so a v4 client
// that catches up by history moves its event cursor past the message and shows the right counts.
// Both are one index probe per row (observation_events_one_created, message_reactions' key).
func (s *Messages) Range(ctx context.Context, convID, fromSeq int64, limit int) ([]chat.Message, error) {
	return queryFullMessages(ctx, s.p.pgx,
		`WHERE conv_id = $1 AND server_id > $2 ORDER BY server_id LIMIT $3`, convID, fromSeq, limit)
}

// History returns up to limit messages of conv with server_id < before (the newest when before is
// 0), oldest first, each with its event_seq and reacts like Range (v1 GET /history, spec §10 F8).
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

// queryFullMessages selects messages (msgColumns) plus, per row, its message_created event_seq,
// its reacts and its reaction_revision. tail is the WHERE / ORDER BY / LIMIT over messages.
func queryFullMessages(ctx context.Context, q querier, tail string, args ...any) ([]chat.Message, error) {
	rows, err := q.Query(ctx,
		`SELECT `+msgColumns+`,
		        COALESCE((SELECT e.event_seq FROM observation_events e
		                   WHERE e.conv_id = messages.conv_id AND e.message_seq = messages.server_id
		                     AND e.kind = 'message_created'), 0),
		        COALESCE((SELECT json_agg(json_build_object('u', r.user_id, 'k', r.react_key, 'n', r.count)
		                                  ORDER BY r.user_id, r.react_key)
		                   FROM message_reactions r
		                  WHERE r.conv_id = messages.conv_id AND r.message_seq = messages.server_id), '[]'::json),
		        reaction_revision
		   FROM messages `+tail, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (chat.Message, error) {
		var eventSeq, rev int64
		var reacts []struct {
			U string `json:"u"`
			K string `json:"k"`
			N int64  `json:"n"`
		}
		m, err := scanMessageWith(r, &eventSeq, &reacts, &rev)
		m.EventSeq, m.ReactionRevision = eventSeq, rev
		for _, x := range reacts {
			m.Reactions = append(m.Reactions, chat.Reaction{User: x.U, ReactKey: x.K, Count: x.N})
		}
		return m, err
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
