package postgres

import (
	"context"
	"math"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/jackc/pgx/v5"
)

// History returns up to limit messages of conv with server_id below beforeServerID (0 = from the
// newest), newest first, and whether older ones remain: the read behind SYNC_BATCH (history is
// kept, one copy per chat; the device queues only point at it). One index range scan on the
// primary key. Each message carries its reacts and rev, so a device that loads older history shows
// the right counts.
func (s *Messages) History(ctx context.Context, convID, beforeServerID int64, limit int) ([]chat.Message, bool, error) {
	if beforeServerID <= 0 {
		beforeServerID = math.MaxInt64
	}
	rows, err := s.p.pgx.Query(ctx,
		`SELECT `+msgColumns+`,
		        COALESCE((SELECT json_agg(json_build_object('u', r.user_id, 'k', r.react_key, 'n', r.count)
		                                  ORDER BY r.user_id, r.react_key)
		                   FROM message_reactions r
		                  WHERE r.conv_id = messages.conv_id AND r.server_id = messages.server_id), '[]'::json),
		        reaction_revision
		   FROM messages WHERE conv_id = $1 AND server_id < $2 ORDER BY server_id DESC LIMIT $3`,
		convID, beforeServerID, limit+1)
	if err != nil {
		return nil, false, err
	}
	out, err := pgx.CollectRows(rows, scanWithReacts)
	if err != nil {
		return nil, false, err
	}
	if len(out) > limit {
		return out[:limit], true, nil
	}
	return out, false, nil
}

// scanWithReacts reads msgColumns plus the reacts JSON and reaction_revision.
func scanWithReacts(r pgx.CollectableRow) (chat.Message, error) {
	var rev int64
	var reacts []struct {
		U string `json:"u"`
		K string `json:"k"`
		N int64  `json:"n"`
	}
	m, err := scanMessageWith(r, &reacts, &rev)
	m.ReactionRevision = rev
	for _, x := range reacts {
		m.Reactions = append(m.Reactions, chat.Reaction{User: x.U, ReactKey: x.K, Count: x.N})
	}
	return m, err
}

// SendersIn lists, sorted, who sent normal messages with server_id in (from, to] of conv, other
// than except: the only people a receipt for that range concerns (spec decision 16). Recall rows
// are left out; the recalled original still counts, its sender may want to know it was seen
// before. One range scan on the primary key.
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

// LastServerID returns the newest server_id of conv (0 if it has none). Receipts clamp an up_to_id
// to it: the cursors only move forward, so one bogus huge value would pin them forever.
func (s *Messages) LastServerID(ctx context.Context, convID int64) (int64, error) {
	var n int64
	err := s.p.pgx.QueryRow(ctx,
		`SELECT COALESCE(MAX(server_id), 0) FROM messages WHERE conv_id = $1`, convID).Scan(&n)
	return n, err
}

// UnreadCap is where unread counting stops: the sidebar shows "99+" past it.
const UnreadCap = 100

// UnreadCounts returns, for each sidebar item, how many messages other members sent after the
// item's ReadID, counting at most UnreadCap. One query for all items; each count is a range scan
// of the primary key that stops after UnreadCap rows.
func (s *Pool) UnreadCounts(ctx context.Context, user string, items []chat.InboxItem) ([]int64, error) {
	convs, reads := make([]int64, len(items)), make([]int64, len(items))
	for i, it := range items {
		convs[i], reads[i] = it.ConvID, it.ReadID
	}
	rows, err := s.pgx.Query(ctx, `
		SELECT (SELECT count(*) FROM (SELECT 1 FROM messages m
		          WHERE m.conv_id = k.conv AND m.server_id > k.read AND m.sender_user <> $3
		          LIMIT $4) AS x)
		  FROM unnest($1::bigint[], $2::bigint[]) WITH ORDINALITY AS k(conv, read, n)
		 ORDER BY k.n`, convs, reads, user, UnreadCap)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[int64])
}
