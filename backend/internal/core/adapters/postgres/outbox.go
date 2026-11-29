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
	"github.com/jackc/pgx/v5"
)

// DoneOutbox deletes the outbox row (conv, serverID, kind, rev) once fan-out for it succeeded
// (kind is "message", "recall" or "react"; rev is 0 except for a react row). Deleting a row that
// is already gone (the sweeper got there first, or a retry re-ran fan-out) is a no-op. It does not
// check the lease token: the fast path just delivered the row, so it is done whoever holds a lease
// on it.
func (p *Pool) DoneOutbox(ctx context.Context, convID, serverID int64, kind string, rev int64) error {
	_, err := p.pgx.Exec(ctx,
		`DELETE FROM outbox WHERE conv_id = $1 AND server_id = $2 AND kind = $3 AND rev = $4`,
		convID, serverID, kind, rev)
	return err
}

// OutboxLease is how long a sweeper owns the rows it claimed. It has to outlast one fan-out
// batch; if the sweeper dies, the rows become claimable again when it passes.
const OutboxLease = 30 * time.Second

// maxLastError caps the text kept in outbox.last_error so one huge error can't bloat the row.
const maxLastError = 500

// claimed is one outbox row a sweeper holds a lease on: the message (or, for a react row, the
// react update) to deliver, the row's key and the token that proves the lease at delete time.
type claimed struct {
	msg   chat.Message
	react *chat.ReactPush // set when the row is a react row
	kind  string
	rev   int64
	token uuid.UUID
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
		if o.React != nil {
			return errNotAMessage
		}
		return fn(o.Msg)
	})
}

// errNotAMessage backs off a react row when a message-only caller claimed it: never delivered as
// the message it is about, never dropped.
var errNotAMessage = errors.New("outbox row is a react update; ClaimOutbox delivers it")

// ClaimOutbox is ClaimStale for every kind of row: each claimed row comes back as the message or
// recall it stands for or, for a react row, as the react update at its rev with the message's full
// reaction set and the tap. Each carries the members' ORIGINAL pts. The lease, token and back-off
// rules are ClaimStale's.
func (p *Pool) ClaimOutbox(ctx context.Context, olderThan time.Duration, limit int, fn func(appdelivery.Outboxed) error) (int, error) {
	rows, err := p.pgx.Query(ctx,
		`WITH claimed AS (
		     UPDATE outbox
		        SET locked_until = clock_timestamp() + make_interval(secs => $3),
		            lock_token   = gen_random_uuid()
		      WHERE (conv_id, server_id, kind, rev) IN (
		            SELECT conv_id, server_id, kind, rev FROM outbox
		             WHERE created_at < now() - make_interval(secs => $1)
		               AND next_try <= now()
		               AND (locked_until IS NULL OR locked_until < now())
		             ORDER BY next_try
		             LIMIT $2
		               FOR UPDATE SKIP LOCKED)
		  RETURNING conv_id, server_id, kind AS okind, rev AS orev, lock_token, next_try)
		 SELECT `+msgColumns+`, c.okind, c.orev, c.lock_token
		   FROM claimed c
		   JOIN messages USING (conv_id, server_id)
		  ORDER BY c.next_try, conv_id, c.server_id, c.orev`,
		olderThan.Seconds(), limit, OutboxLease.Seconds())
	if err != nil {
		return 0, err
	}
	batch, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (claimed, error) {
		var c claimed
		var err error
		c.msg, err = scanMessageWith(r, &c.kind, &c.rev, &c.token)
		return c, err
	})
	if err != nil {
		return 0, err
	}
	// The members' per-user pts (v1, spec §6.1): user_updates by (conv_id, server_id, kind, rev),
	// the same rows the commits wrote, so a redelivery carries each member's ORIGINAL pts and the
	// CS and the client can drop it as already seen. One read for the whole batch.
	keys := make([]updateKey, len(batch))
	for i, c := range batch {
		keys[i] = updateKey{c.msg.ConvID, c.msg.ServerID, c.kind, c.rev}
	}
	pts, err := writtenUpdatesMany(ctx, p.pgx, keys)
	if err != nil {
		return 0, err
	}
	var refs []reactRef
	for _, c := range batch {
		if c.kind == UpdateReact {
			refs = append(refs, reactRef{c.msg.ConvID, c.msg.ServerID, c.rev})
		}
	}
	payloads, err := reactPayloads(ctx, p.pgx, refs)
	if err != nil {
		return 0, err
	}
	for i := range batch {
		c := &batch[i]
		got := pts[updateKey{c.msg.ConvID, c.msg.ServerID, c.kind, c.rev}]
		if c.kind == UpdateReact {
			c.react = &chat.ReactPush{ConvID: c.msg.ConvID, Pts: got,
				React: payloads[reactRef{c.msg.ConvID, c.msg.ServerID, c.rev}]}
		} else {
			c.msg.Pts = got
		}
	}
	return p.deliverClaimed(ctx, batch, fn)
}

// deliverClaimed runs fn over claimed rows and settles each one under its token.
func (p *Pool) deliverClaimed(ctx context.Context, batch []claimed, fn func(appdelivery.Outboxed) error) (int, error) {
	done := 0
	for _, c := range batch {
		if ferr := fn(appdelivery.Outboxed{Msg: c.msg, React: c.react}); ferr != nil {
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
				`UPDATE outbox SET attempts = attempts + 1, last_error = $6,
				        locked_until = NULL, lock_token = NULL,
				        next_try = clock_timestamp() + make_interval(secs => LEAST(attempts + 1, 30))
				                   + random() * interval '1 second'
				  WHERE conv_id = $1 AND server_id = $2 AND kind = $3 AND rev = $4 AND lock_token = $5`,
				c.msg.ConvID, c.msg.ServerID, c.kind, c.rev, c.token, msg); err != nil {
				return done, err
			}
			continue
		}
		tag, err := p.pgx.Exec(ctx,
			`DELETE FROM outbox WHERE conv_id = $1 AND server_id = $2 AND kind = $3 AND rev = $4 AND lock_token = $5`,
			c.msg.ConvID, c.msg.ServerID, c.kind, c.rev, c.token)
		if err != nil {
			return done, err
		}
		done += int(tag.RowsAffected())
	}
	return done, nil
}

// OutboxRow names one outbox row: (conv_id, server_id, kind, rev).
type OutboxRow struct {
	ConvID, ServerID int64
	Kind             string
	Rev              int64
}

// DeleteOutbox removes completed rows in one statement, after fan-out succeeds (OutboxBatcher
// batches the calls). Rows already gone are skipped, so a retry is harmless.
func (p *Pool) DeleteOutbox(ctx context.Context, keys []OutboxRow) error {
	if len(keys) == 0 {
		return nil
	}
	convs, ids, kinds, revs := make([]int64, len(keys)), make([]int64, len(keys)), make([]string, len(keys)), make([]int64, len(keys))
	for i, k := range keys {
		convs[i], ids[i], kinds[i], revs[i] = k.ConvID, k.ServerID, k.Kind, k.Rev
	}
	_, err := p.pgx.Exec(ctx,
		`DELETE FROM outbox o USING unnest($1::bigint[], $2::bigint[], $3::text[], $4::bigint[]) AS k(conv_id, server_id, kind, rev)
		  WHERE o.conv_id = k.conv_id AND o.server_id = k.server_id AND o.kind = k.kind AND o.rev = k.rev`,
		convs, ids, kinds, revs)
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
	queue  chan OutboxRow
	stop   chan struct{}
	done   chan struct{}
	mu     sync.RWMutex
	closed bool
}

// NewOutboxBatcher starts one worker with a 1024-hint queue and 128-hint steady-state batch;
// a full queue falls back to the original synchronous delete rather than growing memory.
func NewOutboxBatcher(p *Pool) *OutboxBatcher {
	b := &OutboxBatcher{p: p, queue: make(chan OutboxRow, 1024), stop: make(chan struct{}), done: make(chan struct{})}
	go func() {
		tick := time.NewTicker(10 * time.Millisecond)
		defer tick.Stop()
		b.run(tick.C)
	}()
	return b
}

// Enqueue accepts a completion only after fan-out succeeded. A cancelled caller or closed
// worker cannot discard a durable row; the caller reports the error and recovery still works.
func (b *OutboxBatcher) Enqueue(ctx context.Context, conv, serverID int64, kind string, rev int64) error {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.closed {
		return errors.New("outbox batcher closed")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case b.queue <- OutboxRow{ConvID: conv, ServerID: serverID, Kind: kind, Rev: rev}:
		return nil
	default:
		return b.p.DoneOutbox(ctx, conv, serverID, kind, rev)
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
	batch := make([]OutboxRow, 0, 128)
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
func (b *OutboxBatcher) flush(batch []OutboxRow) {
	if len(batch) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := b.p.DeleteOutbox(ctx, batch); err != nil {
		slog.Warn("outbox batch cleanup failed; durable rows remain for recovery", "count", len(batch), "err", err)
	}
}
