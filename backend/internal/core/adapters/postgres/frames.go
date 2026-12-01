package postgres

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/jackc/pgx/v5"
)

var _ appreaction.FrameStore = (*Frames)(nil)

// Frames is the multi-react store (MR-1): each member's count per react in message_reactions, the
// message's revision in messages.reaction_revision, every op an observation event with an outbox
// row. Schema: the MR-1 section of migrations/001_init.sql. (The name is from the shared-frame
// design it replaced.)
type Frames struct{ p *Pool }

// NewFrames returns the react store over p.
func NewFrames(p *Pool) *Frames { return &Frames{p: p} }

// Apply is one transaction, in this order:
//
//  1. Lock the message row FOR UPDATE. Two ops on one message are decided one after the other, so
//     two devices tapping at once both count and the revision moves by one each. Recall takes the
//     same lock (lockRecallable), so a react can't land on a message being recalled. Lock order is
//     message row, then the event counter, the same as a recall's, so the two can't deadlock.
//  2. Read the rest of ReactState: the prior answer for (user, device, op_id), membership, the
//     react in the catalogue, the actor's count of it (an add) or whether they have any (a clear).
//  3. Decide (domain/reaction). A refusal or a replay writes nothing.
//  4. Register the device (its row is the event's foreign key; a disabled user or revoked device
//     is refused like a non-member), take the next event_seq, write the event, the count or the
//     clear and the revision (an APPLIED op only), and the outbox row keyed by the event.
//
// The ACK follows COMMIT, and fan-out starts after it (the application's EventScheduler); the
// outbox row is what delivers the event if that fast path never runs.
func (f *Frames) Apply(ctx context.Context, a reaction.Actor, op reaction.ReactOp,
	decide func(reaction.ReactState) reaction.Decision) (reaction.Decision, *reaction.Event, error) {
	tx, err := f.p.pgx.Begin(ctx)
	if err != nil {
		return reaction.Decision{}, nil, err
	}
	defer tx.Rollback(ctx)

	st, err := reactState(ctx, tx, a, op)
	if err != nil {
		return reaction.Decision{}, nil, err
	}
	d := decide(st)
	if !d.Write {
		return d, nil, tx.Commit(ctx)
	}
	switch err := register(ctx, tx, a.User, a.Device, op.Conv); {
	case errors.Is(err, chat.ErrUserDisabled), errors.Is(err, chat.ErrDeviceRevoked):
		return reaction.Decision{Code: reaction.Forbidden}, nil, nil
	case err != nil:
		return reaction.Decision{}, nil, err
	}
	seq, err := nextEventSeq(ctx, tx, op.Conv)
	if err != nil {
		return reaction.Decision{}, nil, err
	}
	d.EventSeq = seq
	ev := reaction.EventFor(op, a, d, seq)
	var reactID, reactKey, effect any // NULL for a clear; effect NULL for a click
	if ev.Kind == reaction.EventReactionAdded {
		reactID, reactKey = ev.ReactID, ev.ReactKey
		if ev.Effect != reaction.EffectTap {
			effect = ev.Effect
		}
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO observation_events (conv_id, event_seq, kind, message_seq, actor_user, actor_device,
		                                 client_event_id, react_key, react_id, count, delta, reaction_revision, is_noop, effect)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
		op.Conv, seq, ev.Kind, op.Seq, a.User, a.Device, op.OpID, reactKey, reactID, ev.Count, ev.Delta, d.Revision, ev.Noop, effect); err != nil {
		return reaction.Decision{}, nil, fmt.Errorf("react event: %w", err)
	}
	if d.Code == reaction.Applied {
		if err := writeReact(ctx, tx, a, op, d); err != nil {
			return reaction.Decision{}, nil, err
		}
	}
	if _, err := tx.Exec(ctx, `INSERT INTO outbox (conv_id, server_id, event_seq) VALUES ($1, $2, $3)`,
		op.Conv, op.Seq, seq); err != nil {
		return reaction.Decision{}, nil, fmt.Errorf("react outbox: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return reaction.Decision{}, nil, err
	}
	return d, &ev, nil
}

// reactState reads what Decide needs, the message row locked first.
func reactState(ctx context.Context, tx pgx.Tx, a reaction.Actor, op reaction.ReactOp) (reaction.ReactState, error) {
	st := reaction.ReactState{Reacts: map[string]string{}}
	var kind string
	var recalled *time.Time
	err := tx.QueryRow(ctx,
		`SELECT kind, recalled_at, reaction_revision FROM messages WHERE conv_id = $1 AND server_id = $2 FOR UPDATE`,
		op.Conv, op.Seq).Scan(&kind, &recalled, &st.Revision)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
	case err != nil:
		return st, fmt.Errorf("lock message: %w", err)
	default:
		// A recall row is a message of its own but not one anybody can react to.
		st.Exists, st.Recalled = kind == "msg", recalled != nil
	}

	var e reaction.Event
	err = tx.QueryRow(ctx,
		`SELECT kind, conv_id, message_seq, COALESCE(react_id::text, ''), COALESCE(react_key, ''),
		        count, delta, reaction_revision, is_noop, event_seq, COALESCE(effect, '')
		   FROM observation_events
		  WHERE actor_user = $1 AND actor_device = $2 AND client_event_id = $3
		    AND kind IN ('reaction_added', 'reactions_cleared')`,
		a.User, a.Device, op.OpID).Scan(&e.Kind, &e.Conv, &e.MessageSeq, &e.ReactID, &e.ReactKey,
		&e.Count, &e.Delta, &e.Revision, &e.Noop, &e.EventSeq, &e.Effect)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
	case err != nil:
		return st, fmt.Errorf("prior op: %w", err)
	default:
		e.OpID = op.OpID
		p := reaction.PriorOf(e)
		st.Prior = &p
	}

	if err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM conv_members WHERE conv_id = $1 AND user_id = $3 AND left_at IS NULL),
		        EXISTS (SELECT 1 FROM message_reactions WHERE conv_id = $1 AND message_seq = $2 AND user_id = $3)`,
		op.Conv, op.Seq, a.User).Scan(&st.Member, &st.HasReacts); err != nil {
		return st, fmt.Errorf("members and reacts: %w", err)
	}

	// Only a well-formed uuid can be in the catalogue; anything else would fail the cast.
	if _, err := uuid.Parse(op.ReactID); op.Kind == reaction.OpAdd && err == nil {
		var k string
		err := tx.QueryRow(ctx, `SELECT react_key FROM reacts WHERE react_id = $1 AND status = 'published'`, op.ReactID).Scan(&k)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
		case err != nil:
			return st, fmt.Errorf("react: %w", err)
		default:
			st.Reacts[op.ReactID] = k
			if err := tx.QueryRow(ctx,
				`SELECT COALESCE((SELECT count FROM message_reactions
				                   WHERE conv_id = $1 AND message_seq = $2 AND user_id = $3 AND react_key = $4), 0)`,
				op.Conv, op.Seq, a.User, k).Scan(&st.Count); err != nil {
				return st, fmt.Errorf("count: %w", err)
			}
		}
	}
	return st, nil
}

// writeReact stores an APPLIED decision: the actor's count (an add) or none of their rows (a
// clear), and the revision. A newer version of the react (another react_id, same key) takes over
// the row.
func writeReact(ctx context.Context, tx pgx.Tx, a reaction.Actor, op reaction.ReactOp, d reaction.Decision) error {
	var err error
	if op.Kind == reaction.OpClear {
		_, err = tx.Exec(ctx, `DELETE FROM message_reactions WHERE conv_id = $1 AND message_seq = $2 AND user_id = $3`,
			op.Conv, op.Seq, a.User)
	} else {
		_, err = tx.Exec(ctx,
			`INSERT INTO message_reactions (conv_id, message_seq, user_id, react_key, react_id, count)
			 VALUES ($1, $2, $3, $4, $5, $6)
			 ON CONFLICT (conv_id, message_seq, user_id, react_key) DO UPDATE
			    SET react_id = EXCLUDED.react_id, count = EXCLUDED.count, updated_at = now()`,
			op.Conv, op.Seq, a.User, d.ReactKey, op.ReactID, d.Count)
	}
	if err != nil {
		return fmt.Errorf("react row: %w", err)
	}
	if _, err := tx.Exec(ctx, `UPDATE messages SET reaction_revision = $3 WHERE conv_id = $1 AND server_id = $2`,
		op.Conv, op.Seq, d.Revision); err != nil {
		return fmt.Errorf("react revision: %w", err)
	}
	return nil
}

// EventsAfter implements appreaction.FrameStore. One read-only REPEATABLE READ transaction is one
// snapshot: the high-water mark, the pruned mark and the page agree even while the prune job or a
// writer commits. The high-water mark bounds the page when the caller gave none, so a page never
// holds an event past the mark it reports. The prune job always keeps the newest event and deletes
// only a prefix (RC-30), so max is the high water and min - 1 is the pruned mark.
func (f *Frames) EventsAfter(ctx context.Context, conv, after, through int64, limit int) ([]reaction.Event, int64, int64, error) {
	tx, err := f.p.pgx.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, 0, 0, err
	}
	defer tx.Rollback(ctx)
	var high, pruned int64
	if err := tx.QueryRow(ctx,
		`SELECT COALESCE(max(event_seq), 0), COALESCE(min(event_seq), 1) - 1
		   FROM observation_events WHERE conv_id = $1`, conv).Scan(&high, &pruned); err != nil {
		return nil, 0, 0, err
	}
	if through == 0 || through > high {
		through = high
	}
	rows, err := tx.Query(ctx,
		`SELECT conv_id, event_seq, kind, message_seq, actor_user, actor_device, client_event_id,
		        COALESCE(react_id::text, ''), COALESCE(react_key, ''), count, delta, reaction_revision, is_noop,
		        COALESCE(effect, '')
		   FROM observation_events
		  WHERE conv_id = $1 AND event_seq > $2 AND event_seq <= $3
		  ORDER BY event_seq LIMIT $4`, conv, max(after, pruned), through, limit)
	if err != nil {
		return nil, 0, 0, err
	}
	evs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (reaction.Event, error) {
		var e reaction.Event
		err := r.Scan(&e.Conv, &e.EventSeq, &e.Kind, &e.MessageSeq, &e.ActorUser, &e.ActorDevice, &e.OpID,
			&e.ReactID, &e.ReactKey, &e.Count, &e.Delta, &e.Revision, &e.Noop, &e.Effect)
		return e, err
	})
	return evs, high, pruned, err
}

// PruneEvents implements appreaction.FrameStore (RC-30). It finds conversations with an event
// older than before, then deletes each one's prefix through the primary key: the events below the
// first that must stay (young, still in the outbox, or the newest) and at most what is left of
// batch. Deleting only a prefix is what keeps the kept log hole-free, so EVENT_SYNC can tell
// "pruned" from "not committed yet". A pruned add or clear takes its op_id with it: a retry older
// than the window (the client stops after 24 h) would count again, which RC-30 accepts.
// Finding the conversations scans observation_events unless the created_at index is there
// (proposed in the multi-react page, section 10; not in 001_init.sql yet).
func (f *Frames) PruneEvents(ctx context.Context, before time.Time, batch int) (int64, error) {
	rows, err := f.p.pgx.Query(ctx,
		`SELECT DISTINCT conv_id FROM observation_events WHERE created_at < $1 LIMIT $2`, before, batch)
	if err != nil {
		return 0, err
	}
	convs, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return 0, err
	}
	var n int64
	for _, conv := range convs {
		if n >= int64(batch) {
			break
		}
		tag, err := f.p.pgx.Exec(ctx,
			`WITH bounds AS (
			     SELECT min(event_seq) AS lo,
			            LEAST(max(event_seq),
			                  COALESCE(min(event_seq) FILTER (WHERE created_at >= $2 OR EXISTS (
			                      SELECT 1 FROM outbox o
			                       WHERE o.conv_id = observation_events.conv_id
			                         AND o.event_seq = observation_events.event_seq)),
			                           max(event_seq))) AS keep
			       FROM observation_events WHERE conv_id = $1
			 )
			 DELETE FROM observation_events e USING bounds b
			  WHERE e.conv_id = $1 AND e.event_seq < b.keep AND e.event_seq < b.lo + $3`,
			conv, before, int64(batch)-n)
		if err != nil {
			return n, fmt.Errorf("prune conv %d: %w", conv, err)
		}
		n += tag.RowsAffected()
	}
	return n, nil
}

// Reacts implements appreaction.FrameStore. Retired versions are left out: a client can no longer
// add them, and counts already on messages name their react by key.
func (f *Frames) Reacts(ctx context.Context) ([]appreaction.React, error) {
	rows, err := f.p.pgx.Query(ctx,
		`SELECT react_id::text, react_key, renderer, static_path, COALESCE(animation_path, ''), content_sha256
		   FROM reacts WHERE status = 'published' ORDER BY react_id`)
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
