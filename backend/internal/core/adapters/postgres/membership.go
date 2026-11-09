package postgres

import (
	"context"
	"strconv"

	"github.com/jackc/pgx/v5"
)

// IsMember answers the Router's authorize question: may this user write to / read this conv?
// Every request path checks it, because the client is never trusted with access decisions.
// Someone who left (left_at set) keeps their row (and reactions), but loses access.
func (p *Pool) IsMember(ctx context.Context, convID int64, user string) (bool, error) {
	var ok bool
	err := p.pgx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM conv_members WHERE conv_id = $1 AND user_id = $2 AND left_at IS NULL)`,
		convID, user).Scan(&ok)
	return ok, err
}

// Members lists who should receive a message in conv (input to Fan-out). Real systems
// cache this and invalidate on a membership event (Kafka topic group.membership in §2b.3).
// Someone who left keeps their row (and reactions), but loses access: they are not listed.
func (p *Pool) Members(ctx context.Context, convID int64) ([]string, error) {
	rows, err := p.pgx.Query(ctx, `SELECT user_id FROM conv_members WHERE conv_id = $1 AND left_at IS NULL`, convID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// MembersChannel is the NOTIFY channel the conv_members trigger writes to.
const MembersChannel = "members"

// MembershipEvents turns the conv_members NOTIFYs into change events: the payload of each is the
// id of the conversation whose membership just changed.
type MembershipEvents struct{ p *Pool }

// NewMembershipEvents returns the membership events over p.
func NewMembershipEvents(p *Pool) *MembershipEvents { return &MembershipEvents{p: p} }

// Listen holds a LISTEN on MembersChannel until ctx ends or the connection fails; see Pool.Listen.
// A payload that is not a conversation id is ignored.
func (e *MembershipEvents) Listen(ctx context.Context, onReady func(), onChange func(conv int64)) error {
	return e.p.Listen(ctx, MembersChannel, onReady, func(payload string) {
		if conv, err := strconv.ParseInt(payload, 10, 64); err == nil {
			onChange(conv)
		}
	})
}
