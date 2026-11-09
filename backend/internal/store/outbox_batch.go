package store

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"
)

// OutboxBatcher groups successful fast-path deliveries into cleanup transactions. Hints are
// bounded; failed cleanup leaves the durable rows for the sweeper, so no delivery is lost.
type OutboxBatcher struct {
	st     *Store
	queue  chan OutboxKey
	stop   chan struct{}
	done   chan struct{}
	mu     sync.RWMutex
	closed bool
}

// NewOutboxBatcher starts one worker with a 1024-hint queue and 128-hint steady-state batch;
// a full queue falls back to the original synchronous delete rather than growing memory.
func NewOutboxBatcher(st *Store) *OutboxBatcher {
	b := &OutboxBatcher{st: st, queue: make(chan OutboxKey, 1024), stop: make(chan struct{}), done: make(chan struct{})}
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
		return b.st.DoneOutbox(ctx, conv, eventSeq)
	}
}

// Close stops admission and flushes accepted hints before Store.Close. Calls are idempotent.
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
	if err := b.st.DeleteOutbox(ctx, batch); err != nil {
		slog.Warn("outbox batch cleanup failed; durable rows remain for recovery", "count", len(batch), "err", err)
	}
}
