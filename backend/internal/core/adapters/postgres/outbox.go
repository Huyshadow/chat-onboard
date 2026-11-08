package postgres

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
)

// DoneOutbox deletes the outbox row once fan-out for (conv, seq) succeeded. Deleting a row
// that is already gone (the sweeper got there first, or a retry re-ran fan-out) is a no-op.
func (p *Pool) DoneOutbox(ctx context.Context, convID, seq int64) error {
	_, err := p.pgx.Exec(ctx, `DELETE FROM outbox WHERE conv_id = $1 AND seq = $2`, convID, seq)
	return err
}

// ClaimStale is the sweeper's unit of work. In ONE transaction it:
//
//  1. locks up to limit outbox rows older than olderThan (their core had that long to fan out
//     and didn't, so we assume it died),
//  2. calls fn for each message,
//  3. deletes the rows whose fn succeeded, pushes failed ones later (attempts/next_try), and
//     commits.
//
// FOR UPDATE OF o SKIP LOCKED is what lets every core run a sweeper safely: a row locked by
// one sweeper is invisible to the others until that transaction ends, so two cores split the
// backlog instead of both delivering it. It is the same idea as partitions in a Kafka
// consumer group, done with row locks. If this process dies mid-sweep, the transaction rolls
// back, the locks vanish and the rows are swept again: at-least-once, never zero.
//
// Returns how many rows were delivered and deleted.
func (p *Pool) ClaimStale(ctx context.Context, olderThan time.Duration, limit int, fn func(chat.Message) error) (int, error) {
	tx, err := p.pgx.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx,
		`SELECT `+msgColumns+`
		   FROM (SELECT conv_id, seq, next_try FROM outbox
		          WHERE created_at < now() - make_interval(secs => $1)
		            AND next_try <= now()
		          ORDER BY next_try
		          LIMIT $2
		            FOR UPDATE SKIP LOCKED) o
		   JOIN messages USING (conv_id, seq)
		  ORDER BY o.next_try`,
		olderThan.Seconds(), limit)
	if err != nil {
		return 0, err
	}
	var msgs []chat.Message
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			rows.Close()
			return 0, err
		}
		msgs = append(msgs, m)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	done := 0
	for _, m := range msgs {
		if fn(m) != nil {
			// Back off this row (1s, 2s, … capped at 30s) so it can't hog the head of every
			// sweep while newer rows wait (review 2, finding #7).
			if _, err := tx.Exec(ctx,
				`UPDATE outbox SET attempts = attempts + 1,
				        next_try = clock_timestamp() + make_interval(secs => LEAST(attempts + 1, 30))
				  WHERE conv_id = $1 AND seq = $2`, m.ConvID, m.Seq); err != nil {
				return 0, err
			}
			continue
		}
		if _, err := tx.Exec(ctx, `DELETE FROM outbox WHERE conv_id = $1 AND seq = $2`, m.ConvID, m.Seq); err != nil {
			return 0, err
		}
		done++
	}
	return done, tx.Commit(ctx)
}

// OutboxKey names one outbox row.
type OutboxKey struct{ ConvID, Seq int64 }

// DeleteOutbox removes completed rows in one statement, after fan-out succeeds (OutboxBatcher
// batches the calls). Rows already gone are skipped, so a retry is harmless.
func (p *Pool) DeleteOutbox(ctx context.Context, keys []OutboxKey) error {
	if len(keys) == 0 {
		return nil
	}
	convs := make([]int64, len(keys))
	seqs := make([]int64, len(keys))
	for i, k := range keys {
		convs[i], seqs[i] = k.ConvID, k.Seq
	}
	_, err := p.pgx.Exec(ctx,
		`DELETE FROM outbox o USING unnest($1::bigint[], $2::bigint[]) AS k(conv_id, seq)
		  WHERE o.conv_id = k.conv_id AND o.seq = k.seq`, convs, seqs)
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
func (b *OutboxBatcher) Enqueue(ctx context.Context, conv, seq int64) error {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.closed {
		return errors.New("outbox batcher closed")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case b.queue <- OutboxKey{ConvID: conv, Seq: seq}:
		return nil
	default:
		return b.p.DoneOutbox(ctx, conv, seq)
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
