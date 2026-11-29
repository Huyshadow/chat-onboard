package postgres

import (
	"context"

	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/jackc/pgx/v5"
)

var _ appreaction.FrameStore = (*Frames)(nil)

// Frames is the react store: each member's count per react in message_reactions, the message's
// revision in messages.reaction_revision, every decided op a row of react_ops. Schema: the MR-1
// and v1/4 sections of migrations/001_init.sql. (The name is from the shared-frame design it
// replaced.)
type Frames struct {
	p *Pool

	// beforeCommit, when set (tests only), runs after the pts updates and before COMMIT; an error
	// from it rolls the whole batch back (TestReactBatchOneTx).
	beforeCommit func(context.Context, pgx.Tx) error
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

// AppendReactReads implements appreaction.FrameStore (v1/5, spec §6.5): my REACT_READ in one
// transaction. It only READS content (an item counts when user is an active member of its
// conversation and the message exists there), then writes one `react_read` update per counted item
// to user's OWN log, last (F2c: content rows, then user_pts). The message's revision, the counts, the
// read cursor and everyone else's log are not touched: the rev is stored in the log row itself.
// A dropped item has the zero pts in the answer; the others still count.
func (f *Frames) AppendReactReads(ctx context.Context, user string, items []reaction.ReadItem) ([]reaction.ReadResult, error) {
	tx, err := f.p.pgx.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	convs, sids := make([]int64, len(items)), make([]int64, len(items))
	for i, it := range items {
		convs[i], sids[i] = it.ConvID, it.ServerID
	}
	rows, err := tx.Query(ctx, `
		SELECT x.conv_id, x.server_id
		  FROM unnest($1::bigint[], $2::bigint[]) AS x(conv_id, server_id)
		  JOIN conv_members m ON m.conv_id = x.conv_id AND m.user_id = $3 AND m.left_at IS NULL
		  JOIN messages s ON s.conv_id = x.conv_id AND s.server_id = x.server_id`, convs, sids, user)
	if err != nil {
		return nil, err
	}
	type key struct{ conv, sid int64 }
	counted := map[key]bool{}
	for rows.Next() {
		var k key
		if err := rows.Scan(&k.conv, &k.sid); err != nil {
			rows.Close()
			return nil, err
		}
		counted[k] = true
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	res := make([]reaction.ReadResult, len(items))
	for i, it := range items {
		res[i].Item = it
		if !counted[key{it.ConvID, it.ServerID}] {
			continue
		}
		pts, err := appendUpdates(ctx, tx, UpdateReactRead, it.ConvID, it.ServerID, []string{user}, 1, it.Rev)
		if err != nil {
			return nil, err
		}
		res[i].Pts = pts[user]
	}
	if f.beforeCommit != nil {
		if err := f.beforeCommit(ctx, tx); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return res, nil
}
