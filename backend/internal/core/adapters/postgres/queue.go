package postgres

import (
	"context"
	"errors"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/queue"
	"github.com/jackc/pgx/v5"
)

// Queue reads the per-device queues (v2): PULL pages and VERIFY ranges. Entries come joined with
// what they point at, so a device stores a page in one step.
type Queue struct{ p *Pool }

var _ appchat.Queue = (*Queue)(nil)

// NewQueue returns the queue reads over p.
func NewQueue(p *Pool) *Queue { return &Queue{p: p} }

// entryQuery selects queue entries with their message (LATERAL keeps msgColumns unqualified).
const entryQuery = `SELECT q.action_id, q.kind, q.rev, mm.* FROM device_queue q
	CROSS JOIN LATERAL (SELECT ` + msgColumns + ` FROM messages
	                     WHERE conv_id = q.conv_id AND server_id = q.server_id) mm
	WHERE q.user_id = $1 AND q.device_id = $2 `

func scanEntry(r pgx.CollectableRow) (queue.Entry, error) {
	var e queue.Entry
	var rev *int64
	m, err := scanMessageWithPrefix(r, []any{&e.ActionID, &e.Kind, &rev})
	if err != nil {
		return e, err
	}
	e.ConvID, e.ServerID = m.ConvID, m.ServerID
	if rev != nil {
		e.Rev = *rev
	}
	if e.Kind == queue.KindMsg {
		e.Msg = &m
	}
	return e, nil
}

// Pull returns up to limit entries of d with action_id > from, in order. A device with no head
// yet has an empty queue (a new device starts at the server head). from below evicted_upto is
// ErrEvicted. The ack point is from itself: nothing is deleted here.
func (q *Queue) Pull(ctx context.Context, d queue.Device, from int64, limit int) (appchat.PullPage, error) {
	var last, evicted int64
	err := q.p.pgx.QueryRow(ctx,
		`SELECT last_action_id, evicted_upto FROM device_queue_head WHERE user_id = $1 AND device_id = $2`,
		d.User, d.Device).Scan(&last, &evicted)
	if errors.Is(err, pgx.ErrNoRows) {
		return appchat.PullPage{}, nil
	}
	if err != nil {
		return appchat.PullPage{}, err
	}
	if from < evicted {
		return appchat.PullPage{}, appchat.ErrEvicted
	}
	rows, err := q.p.pgx.Query(ctx, entryQuery+`AND q.action_id > $3 ORDER BY q.action_id LIMIT $4`,
		d.User, d.Device, from, limit+1)
	if err != nil {
		return appchat.PullPage{}, err
	}
	es, err := pgx.CollectRows(rows, scanEntry)
	if err != nil {
		return appchat.PullPage{}, err
	}
	page := appchat.PullPage{Entries: es, LastActionID: last}
	if len(es) > limit {
		page.Entries, page.HasMore = es[:limit], true
	}
	return page, nil
}

// Entries returns d's entries whose action_id falls in one of rs, in order (VERIFY → PUSH_MISS).
// The caller bounds the total size.
func (q *Queue) Entries(ctx context.Context, d queue.Device, rs []queue.Range) ([]queue.Entry, error) {
	from, to := make([]int64, len(rs)), make([]int64, len(rs))
	for i, r := range rs {
		from[i], to[i] = r.From, r.To
	}
	rows, err := q.p.pgx.Query(ctx, entryQuery+`AND EXISTS (SELECT 1 FROM unnest($3::bigint[], $4::bigint[]) AS r(lo, hi)
		WHERE q.action_id BETWEEN r.lo AND r.hi) ORDER BY q.action_id`, d.User, d.Device, from, to)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanEntry)
}

// scanMessageWithPrefix scans prefix columns, then msgColumns, into the domain Message.
func scanMessageWithPrefix(row pgx.Row, prefix []any) (chat.Message, error) {
	var r messageRow
	dest := append(prefix, &r.ConvID, &r.ServerID, &r.ClientMsgID, &r.Sender, &r.SenderDevice, &r.Body,
		&r.Attachment, &r.Kind, &r.RefServerID, &r.Recalled, &r.Sealed)
	if err := row.Scan(dest...); err != nil {
		return chat.Message{}, err
	}
	return messageFromRow(r)
}
