package postgres

import (
	"context"

	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/jackc/pgx/v5"
)

var _ appreaction.FrameStore = (*Frames)(nil)

// Frames is the react store: an append-only log. Every decided op is one row of react_ops (its id is
// the seq of the chat's log: txid * 4096 + the row's ordinal in its transaction, see insertOp; migration
// 004); a tap is an INSERT, with no lock on the message row and no totals written (message_reactions and messages.reaction_revision are no longer written by REACT; the
// history still reads them until it is rewritten). Schema: the v1/4 section of migrations/001_init.sql
// and migrations/004_react_log.sql. (The name is from the shared-frame design it replaced.)
type Frames struct {
	p *Pool

	// beforeCommit, when set (tests only), runs before COMMIT; an error from it rolls the message's
	// transaction back (TestApplyMessageOneTx).
	beforeCommit func(context.Context, pgx.Tx) error

	// tapsBefore (tests only) is added to an actor's held count in the TapCap check, so the rule can be
	// exercised without inserting 2^31 rows (TestTapCapStillRejects).
	tapsBefore int64
}

// NewFrames returns the react store over p.
func NewFrames(p *Pool) *Frames { return &Frames{p: p} }

// Reacts implements appreaction.FrameStore: the builtins only (custom reacts are private to their
// owner and the chats using them, §8.14; GET /reacts serves them). Retired versions are left out: a client can no longer
// add them, and counts already on messages name their react by key.
func (f *Frames) Reacts(ctx context.Context) ([]appreaction.React, error) {
	rows, err := f.p.pgx.Query(ctx,
		`SELECT react_id::text, react_key, renderer, static_path, COALESCE(animation_path, ''), content_sha256
		   FROM reacts WHERE status = 'published' AND owner_id IS NULL ORDER BY react_id`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (appreaction.React, error) {
		var x appreaction.React
		err := r.Scan(&x.ID, &x.Key, &x.Renderer, &x.StaticPath, &x.AnimationPath, &x.SHA256)
		return x, err
	})
}

// IsMember implements appreaction.FrameStore.
func (f *Frames) IsMember(ctx context.Context, conv int64, user string) (bool, error) {
	return f.p.IsMember(ctx, conv, user)
}

// MemberCount implements appreaction.FrameStore.
func (f *Frames) MemberCount(ctx context.Context, conv int64) (int, error) {
	var n int
	err := f.p.pgx.QueryRow(ctx, `SELECT count(*) FROM conv_members WHERE conv_id = $1 AND left_at IS NULL`, conv).Scan(&n)
	return n, err
}
