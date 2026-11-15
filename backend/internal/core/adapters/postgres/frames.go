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

// Frames is the Reaction Framing store (RF-1): one shared frame per message in message_frames,
// its revision in messages.reaction_revision, every change an observation event with an outbox
// row. Schema: the RF-1 section of migrations/001_init.sql.
type Frames struct{ p *Pool }

// NewFrames returns the frame store over p.
func NewFrames(p *Pool) *Frames { return &Frames{p: p} }

// Apply is one transaction, in this order:
//
//  1. Lock the message row FOR UPDATE. This is the compare-and-set: two ops on one message are
//     decided one after the other, the second seeing the first's revision. Recall takes the same
//     lock (lockRecallable), so a frame can't land on a message being recalled. Lock order is
//     message row, then the event counter, the same as a recall's, so the two can't deadlock.
//  2. Read the rest of FrameState: the prior answer for (user, device, op_id), membership of the
//     actor and of the frame's owner, the frame, the react in the catalogue.
//  3. Decide (domain/reaction). A refusal or a replay writes nothing.
//  4. Register the device (its row is the event's foreign key; a disabled user or revoked device
//     is refused like a non-member), take the next event_seq, write the event, the frame and the
//     revision (an APPLIED op only), and the outbox row keyed by the event.
//
// The ACK follows COMMIT, and fan-out starts after it (the application's EventScheduler); the
// outbox row is what delivers the event if that fast path never runs.
func (f *Frames) Apply(ctx context.Context, a reaction.Actor, op reaction.FrameOp,
	decide func(reaction.FrameState) reaction.Decision) (reaction.Decision, *reaction.Event, error) {
	tx, err := f.p.pgx.Begin(ctx)
	if err != nil {
		return reaction.Decision{}, nil, err
	}
	defer tx.Rollback(ctx)

	st, err := frameState(ctx, tx, a, op)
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
	var reactID, reactKey any // NULL for a remove
	if ev.Kind == reaction.EventFrameSelected && d.Frame != nil {
		reactID, reactKey = d.Frame.ReactID, d.Frame.ReactKey
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO observation_events (conv_id, event_seq, kind, message_seq, actor_user, actor_device,
		                                 client_event_id, react_key, react_id, reaction_revision, is_noop)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
		op.Conv, seq, ev.Kind, op.Seq, a.User, a.Device, op.OpID, reactKey, reactID, d.Revision, ev.Noop); err != nil {
		return reaction.Decision{}, nil, fmt.Errorf("frame event: %w", err)
	}
	if d.Code == reaction.Applied {
		if err := writeFrame(ctx, tx, op, d); err != nil {
			return reaction.Decision{}, nil, err
		}
	}
	if _, err := tx.Exec(ctx, `INSERT INTO outbox (conv_id, seq, event_seq) VALUES ($1, $2, $3)`,
		op.Conv, op.Seq, seq); err != nil {
		return reaction.Decision{}, nil, fmt.Errorf("frame outbox: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return reaction.Decision{}, nil, err
	}
	return d, &ev, nil
}

// frameState reads what Decide needs, the message row locked first.
func frameState(ctx context.Context, tx pgx.Tx, a reaction.Actor, op reaction.FrameOp) (reaction.FrameState, error) {
	st := reaction.FrameState{Reacts: map[string]string{}}
	var kind string
	var recalled *time.Time
	err := tx.QueryRow(ctx,
		`SELECT kind, recalled_at, reaction_revision FROM messages WHERE conv_id = $1 AND seq = $2 FOR UPDATE`,
		op.Conv, op.Seq).Scan(&kind, &recalled, &st.Revision)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
	case err != nil:
		return st, fmt.Errorf("lock message: %w", err)
	default:
		// A recall row is a message of its own but not one anybody can frame.
		st.Exists, st.Recalled = kind == "msg", recalled != nil
	}

	var p reaction.Prior
	var pkind, preact, pkey string
	var noop bool
	err = tx.QueryRow(ctx,
		`SELECT kind, conv_id, message_seq, COALESCE(react_id::text, ''), COALESCE(react_key, ''),
		        reaction_revision, is_noop, event_seq
		   FROM observation_events
		  WHERE actor_user = $1 AND actor_device = $2 AND client_event_id = $3
		    AND kind IN ('frame_selected', 'frame_removed')`,
		a.User, a.Device, op.OpID).Scan(&pkind, &p.Op.Conv, &p.Op.Seq, &preact, &pkey, &p.Revision, &noop, &p.EventSeq)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
	case err != nil:
		return st, fmt.Errorf("prior op: %w", err)
	default:
		// The event keeps everything the op was: its base is the revision before an applied
		// change, or the revision itself for a no-op (Decide only no-ops on base == revision).
		p.Op.Kind, p.Op.OpID, p.Code, p.Op.BaseRevision = reaction.OpSelect, op.OpID, reaction.Applied, p.Revision-1
		if pkind == reaction.EventFrameRemoved {
			p.Op.Kind = reaction.OpRemove
		}
		if noop {
			p.Code, p.Op.BaseRevision = reaction.Noop, p.Revision
		}
		if p.Op.Kind == reaction.OpSelect {
			p.Op.ReactID = preact
			p.Frame = &reaction.Frame{ReactID: preact, ReactKey: pkey, Owner: a.User}
		}
		st.Prior = &p
	}

	var owner, react, key *string
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM conv_members WHERE conv_id = $1 AND user_id = $3 AND left_at IS NULL),
		        f.updated_by, f.react_id::text, f.react_key,
		        EXISTS (SELECT 1 FROM conv_members WHERE conv_id = $1 AND user_id = f.updated_by AND left_at IS NULL)
		   FROM (SELECT 1) one
		   LEFT JOIN message_frames f ON f.conv_id = $1 AND f.message_seq = $2`,
		op.Conv, op.Seq, a.User).Scan(&st.Member, &owner, &react, &key, &st.OwnerMember); err != nil {
		return st, fmt.Errorf("frame and members: %w", err)
	}
	if owner != nil {
		st.Frame = &reaction.Frame{ReactID: *react, ReactKey: *key, Owner: *owner}
	}

	// Only a well-formed uuid can be in the catalogue; anything else would fail the cast.
	if _, err := uuid.Parse(op.ReactID); op.Kind == reaction.OpSelect && err == nil {
		var k string
		err := tx.QueryRow(ctx, `SELECT react_key FROM reacts WHERE react_id = $1 AND status = 'published'`, op.ReactID).Scan(&k)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
		case err != nil:
			return st, fmt.Errorf("react: %w", err)
		default:
			st.Reacts[op.ReactID] = k
		}
	}
	return st, nil
}

// writeFrame stores an APPLIED decision: the frame row (deleted on a remove) and the revision.
func writeFrame(ctx context.Context, tx pgx.Tx, op reaction.FrameOp, d reaction.Decision) error {
	var err error
	if d.Frame == nil {
		_, err = tx.Exec(ctx, `DELETE FROM message_frames WHERE conv_id = $1 AND message_seq = $2`, op.Conv, op.Seq)
	} else {
		_, err = tx.Exec(ctx,
			`INSERT INTO message_frames (conv_id, message_seq, react_id, react_key, updated_by)
			 VALUES ($1, $2, $3, $4, $5)
			 ON CONFLICT (conv_id, message_seq) DO UPDATE
			    SET react_id = EXCLUDED.react_id, react_key = EXCLUDED.react_key,
			        updated_by = EXCLUDED.updated_by, updated_at = now()`,
			op.Conv, op.Seq, d.Frame.ReactID, d.Frame.ReactKey, d.Frame.Owner)
	}
	if err != nil {
		return fmt.Errorf("frame row: %w", err)
	}
	if _, err := tx.Exec(ctx, `UPDATE messages SET reaction_revision = $3 WHERE conv_id = $1 AND seq = $2`,
		op.Conv, op.Seq, d.Revision); err != nil {
		return fmt.Errorf("frame revision: %w", err)
	}
	return nil
}

// EventsAfter implements appreaction.FrameStore. The high-water mark is read first and bounds the
// page when the caller gave none, so a page never holds an event past the mark it reports.
func (f *Frames) EventsAfter(ctx context.Context, conv, after, through int64, limit int) ([]reaction.Event, int64, error) {
	var high int64
	if err := f.p.pgx.QueryRow(ctx,
		`SELECT COALESCE(max(event_seq), 0) FROM observation_events WHERE conv_id = $1`, conv).Scan(&high); err != nil {
		return nil, 0, err
	}
	if through == 0 || through > high {
		through = high
	}
	rows, err := f.p.pgx.Query(ctx,
		`SELECT conv_id, event_seq, kind, message_seq, actor_user, actor_device, client_event_id,
		        COALESCE(react_id::text, ''), reaction_revision, is_noop
		   FROM observation_events
		  WHERE conv_id = $1 AND event_seq > $2 AND event_seq <= $3
		  ORDER BY event_seq LIMIT $4`, conv, after, through, limit)
	if err != nil {
		return nil, 0, err
	}
	evs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (reaction.Event, error) {
		var e reaction.Event
		err := r.Scan(&e.Conv, &e.EventSeq, &e.Kind, &e.MessageSeq, &e.ActorUser, &e.ActorDevice, &e.OpID,
			&e.ReactID, &e.Revision, &e.Noop)
		return e, err
	})
	return evs, high, err
}

// Reacts implements appreaction.FrameStore. Retired versions are left out: a client can no longer
// select them, and frames already on messages name their react by id.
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
