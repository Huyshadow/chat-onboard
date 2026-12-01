package postgres

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/google/uuid"
	appdelivery "github.com/huydang/backend/internal/core/application/delivery"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
	"github.com/jackc/pgx/v5"
)

// DoneOutbox deletes the outbox row once fan-out for (conv, eventSeq) succeeded. Deleting a row
// that is already gone (the sweeper got there first, or a retry re-ran fan-out) is a no-op. It
// does not check the lease token: the fast path just delivered the event, so the row is done
// whoever holds a lease on it.
func (p *Pool) DoneOutbox(ctx context.Context, convID, eventSeq int64) error {
	_, err := p.pgx.Exec(ctx, `DELETE FROM outbox WHERE conv_id = $1 AND event_seq = $2`, convID, eventSeq)
	return err
}

// OutboxLease is how long a sweeper owns the rows it claimed. It has to outlast one fan-out
// batch; if the sweeper dies, the rows become claimable again when it passes.
const OutboxLease = 30 * time.Second

// maxLastError caps the text kept in outbox.last_error so one huge error can't bloat the row.
const maxLastError = 500

// claimed is one outbox row a sweeper holds a lease on: the message to deliver plus the token
// that proves the lease at delete time.
type claimed struct {
	msg      chat.Message
	event    *reaction.Event // set when the row is a react event (MR-1)
	eventSeq int64
	token    uuid.UUID
}

// ClaimStale is the sweeper's unit of work. It:
//
//  1. claims up to limit outbox rows older than olderThan (their core had that long to fan out
//     and didn't, so we assume it died) in ONE short statement: it stamps each row with
//     locked_until = now + OutboxLease and a fresh lock_token, and commits,
//  2. calls fn for each message with NO transaction open,
//  3. per row, deletes it if fn succeeded, or records the failure and backs it off.
//
// Why a lease and not one long transaction (the earlier design): the transaction held row locks
// and a pooled connection for as long as the slowest fan-out took, so a stuck Redis could starve
// the pool. A lease holds nothing: FOR UPDATE SKIP LOCKED only protects the claim statement, and
// from then on locked_until keeps other sweepers away, so two cores still split the backlog
// instead of both delivering it.
//
// At-least-once still holds. If this process dies after the claim, locked_until passes and the
// row is claimed again. The token is what makes a slow sweeper safe: its DELETE and failure
// UPDATE both say "AND lock_token = $token", so after another sweeper reclaimed the row (a new
// token) they match nothing and cannot undo that claim.
//
// Returns how many rows were delivered and deleted by this call.
func (p *Pool) ClaimStale(ctx context.Context, olderThan time.Duration, limit int, fn func(chat.Message) error) (int, error) {
	return p.ClaimOutbox(ctx, olderThan, limit, func(o appdelivery.Outboxed) error {
		if o.Event != nil {
			return errNotAMessage
		}
		return fn(o.Msg)
	})
}

// errNotAMessage backs off a frame event's row when a message-only caller claimed it: never
// delivered as the message it is about, never dropped.
var errNotAMessage = errors.New("outbox row is a frame event; ClaimOutbox delivers it")

// ClaimOutbox is ClaimStale for every kind of row (RF-1): each claimed row comes back as the
// message it created or, for a frame change, as its observation event, looked up by the row's
// own (conv_id, event_seq). The lease, token and back-off rules are ClaimStale's.
func (p *Pool) ClaimOutbox(ctx context.Context, olderThan time.Duration, limit int, fn func(appdelivery.Outboxed) error) (int, error) {
	rows, err := p.pgx.Query(ctx,
		`WITH claimed AS (
		     UPDATE outbox
		        SET locked_until = clock_timestamp() + make_interval(secs => $3),
		            lock_token   = gen_random_uuid()
		      WHERE (conv_id, event_seq) IN (
		            SELECT conv_id, event_seq FROM outbox
		             WHERE created_at < now() - make_interval(secs => $1)
		               AND next_try <= now()
		               AND (locked_until IS NULL OR locked_until < now())
		             ORDER BY next_try
		             LIMIT $2
		               FOR UPDATE SKIP LOCKED)
		  RETURNING conv_id, server_id, event_seq, lock_token, next_try)
		 SELECT `+msgColumns+`, c.event_seq, c.lock_token,
		        COALESCE(e.ev_kind, ''), COALESCE(e.ev_user, ''), COALESCE(e.ev_device, ''),
		        COALESCE(e.ev_op, ''), COALESCE(e.ev_react, ''), COALESCE(e.ev_key, ''), COALESCE(e.ev_count, 0),
		        COALESCE(e.ev_delta, 0), COALESCE(e.ev_rev, 0), COALESCE(e.ev_noop, false), COALESCE(e.ev_effect, '')
		   FROM claimed c
		   JOIN messages USING (conv_id, server_id)
		   -- The row's own event (RF-1): a frame change is delivered as it, not as the message. Its
		   -- columns are renamed so they can't collide with the unqualified msgColumns.
		   LEFT JOIN LATERAL (SELECT o.kind AS ev_kind, o.actor_user AS ev_user, o.actor_device AS ev_device,
		                             o.client_event_id AS ev_op, o.react_id::text AS ev_react,
		                             o.react_key AS ev_key, o.count AS ev_count, o.delta AS ev_delta,
		                             o.reaction_revision AS ev_rev, o.is_noop AS ev_noop, o.effect AS ev_effect
		                        FROM observation_events o
		                       WHERE o.conv_id = c.conv_id AND o.event_seq = c.event_seq) e ON true
		  ORDER BY c.next_try, conv_id, c.event_seq`,
		olderThan.Seconds(), limit, OutboxLease.Seconds())
	if err != nil {
		return 0, err
	}
	batch, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (claimed, error) {
		var c claimed
		var err error
		var e reaction.Event
		c.msg, err = scanMessageWith(r, &c.eventSeq, &c.token,
			&e.Kind, &e.ActorUser, &e.ActorDevice, &e.OpID, &e.ReactID, &e.ReactKey, &e.Count, &e.Delta, &e.Revision, &e.Noop, &e.Effect)
		// fan-out clears the row by (conv, event_seq), so the message must carry the row's own
		// event_seq, not one derived from its seq.
		c.msg.EventSeq = c.eventSeq
		if reaction.IsReaction(e.Kind) {
			e.Conv, e.EventSeq, e.MessageSeq = c.msg.ConvID, c.eventSeq, c.msg.ServerID
			c.event = &e
		}
		return c, err
	})
	if err != nil {
		return 0, err
	}
	// The messages' per-user pts (v1, spec §6.1): user_updates by (conv_id, server_id, kind), the
	// same rows the commits wrote, so a redelivery carries each member's ORIGINAL pts and the CS and
	// the client can drop it as already seen. One read for the whole batch. A frame event has none:
	// it is not in the log.
	var keys []updateKey
	for _, c := range batch {
		if c.event == nil {
			keys = append(keys, updateKey{c.msg.ConvID, c.msg.ServerID, updateKindOf(c.msg.Kind)})
		}
	}
	pts, err := writtenUpdatesMany(ctx, p.pgx, keys)
	if err != nil {
		return 0, err
	}
	for i := range batch {
		if batch[i].event == nil {
			m := &batch[i].msg
			m.Pts = pts[updateKey{m.ConvID, m.ServerID, updateKindOf(m.Kind)}]
		}
	}
	return p.deliverClaimed(ctx, batch, fn)
}

// deliverClaimed runs fn over claimed rows and settles each one under its token.
func (p *Pool) deliverClaimed(ctx context.Context, batch []claimed, fn func(appdelivery.Outboxed) error) (int, error) {
	done := 0
	for _, c := range batch {
		if ferr := fn(appdelivery.Outboxed{Msg: c.msg, Event: c.event}); ferr != nil {
			// Back off this row (1s, 2s, … capped at 30s, plus up to 1s of jitter so rows that
			// failed together don't all come due together) so it can't hog the head of every
			// sweep while newer rows wait (review 2, finding #7). The lease is dropped so the
			// row is claimable as soon as next_try passes.
			msg := ferr.Error()
			if len(msg) > maxLastError {
				// Keep complete UTF-8 characters: splitting one makes Postgres reject the
				// settlement instead of releasing the lease and scheduling the retry.
				end := maxLastError
				for end > 0 && msg[end]&0xc0 == 0x80 {
					end--
				}
				msg = msg[:end]
			}
			if _, err := p.pgx.Exec(ctx,
				`UPDATE outbox SET attempts = attempts + 1, last_error = $4,
				        locked_until = NULL, lock_token = NULL,
				        next_try = clock_timestamp() + make_interval(secs => LEAST(attempts + 1, 30))
				                   + random() * interval '1 second'
				  WHERE conv_id = $1 AND event_seq = $2 AND lock_token = $3`,
				c.msg.ConvID, c.eventSeq, c.token, msg); err != nil {
				return done, err
			}
			continue
		}
		tag, err := p.pgx.Exec(ctx,
			`DELETE FROM outbox WHERE conv_id = $1 AND event_seq = $2 AND lock_token = $3`,
			c.msg.ConvID, c.eventSeq, c.token)
		if err != nil {
			return done, err
		}
		done += int(tag.RowsAffected())
	}
	return done, nil
}

// OutboxKey names one outbox row.
type OutboxKey struct{ ConvID, EventSeq int64 }

// DeleteOutbox removes completed rows in one statement, after fan-out succeeds (OutboxBatcher
// batches the calls). Rows already gone are skipped, so a retry is harmless.
func (p *Pool) DeleteOutbox(ctx context.Context, keys []OutboxKey) error {
	if len(keys) == 0 {
		return nil
	}
	convs := make([]int64, len(keys))
	evs := make([]int64, len(keys))
	for i, k := range keys {
		convs[i], evs[i] = k.ConvID, k.EventSeq
	}
	_, err := p.pgx.Exec(ctx,
		`DELETE FROM outbox o USING unnest($1::bigint[], $2::bigint[]) AS k(conv_id, event_seq)
		  WHERE o.conv_id = k.conv_id AND o.event_seq = k.event_seq`, convs, evs)
	return err
}

// OutboxSize counts rows still waiting to be fanned out: the outbox_size gauge on /debug/vars.
// It grows while the sweeper cannot deliver, and drains once it can.
func (p *Pool) OutboxSize(ctx context.Context) (int64, error) {
	var n int64
	err := p.pgx.QueryRow(ctx, `SELECT count(*) FROM outbox`).Scan(&n)
	return n, err
}

// OutboxBatcher groups successful fast-path deliveries into cleanup transactions. Hints are
// bounded; failed cleanup leaves the durable rows for the sweeper, so no delivery is lost.
type OutboxBatcher struct {
	p      *Pool
	queue  chan OutboxKey
	stop   chan struct{}
	done   chan struct{}
	mu     sync.RWMutex
	closed bool
}

// NewOutboxBatcher starts one worker with a 1024-hint queue and 128-hint steady-state batch;
// a full queue falls back to the original synchronous delete rather than growing memory.
func NewOutboxBatcher(p *Pool) *OutboxBatcher {
	b := &OutboxBatcher{p: p, queue: make(chan OutboxKey, 1024), stop: make(chan struct{}), done: make(chan struct{})}
	go func() {
		tick := time.NewTicker(10 * time.Millisecond)
		defer tick.Stop()
		b.run(tick.C)
	}()
	return b
}

// Enqueue accepts a completion only after fan-out succeeded. A cancelled caller or closed
// worker cannot discard a durable row; the caller reports the error and recovery still works.
func (b *OutboxBatcher) Enqueue(ctx context.Context, conv, eventSeq int64) error {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.closed {
		return errors.New("outbox batcher closed")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case b.queue <- OutboxKey{ConvID: conv, EventSeq: eventSeq}:
		return nil
	default:
		return b.p.DoneOutbox(ctx, conv, eventSeq)
	}
}

// Close stops admission and flushes accepted hints before Pool.Close. Calls are idempotent.
func (b *OutboxBatcher) Close() {
	b.mu.Lock()
	if !b.closed {
		b.closed = true
		close(b.stop)
	}
	b.mu.Unlock()
	<-b.done
}

// run flushes every 10ms or 128 hints. Shutdown gathers the bounded remainder into one query.
func (b *OutboxBatcher) run(ticks <-chan time.Time) {
	defer close(b.done)
	batch := make([]OutboxKey, 0, 128)
	for {
		select {
		case key := <-b.queue:
			batch = append(batch, key)
			if len(batch) >= 128 {
				b.flush(batch)
				batch = batch[:0]
			}
		case <-ticks:
			b.flush(batch)
			batch = batch[:0]
		case <-b.stop:
			for {
				select {
				case key := <-b.queue:
					batch = append(batch, key)
				default:
					b.flush(batch)
					return
				}
			}
		}
	}
}

// flush deletes only successful delivery keys. One failed batch needs no in-memory retry:
// its rows stay in Postgres and the ordinary sweeper will deliver and clear them again.
func (b *OutboxBatcher) flush(batch []OutboxKey) {
	if len(batch) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := b.p.DeleteOutbox(ctx, batch); err != nil {
		slog.Warn("outbox batch cleanup failed; durable rows remain for recovery", "count", len(batch), "err", err)
	}
}
