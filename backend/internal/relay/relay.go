// Package relay is the outbox sweeper: the safety net under the fast-path fan-out (ZL-M2).
//
// Normally the core that committed a message fans it out within milliseconds and deletes its
// outbox row. If that core dies between COMMIT and fan-out, the row stays. Every core runs a
// Sweeper; whichever gets there first claims the row (SKIP LOCKED) and delivers it. This is
// what an event bus buys you in the artifact (Kafka consumers replaying msg.committed), built
// from one table and a ticker.
package relay

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/huydang/backend/internal/fanout"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/store"
)

// Defaults. StaleAfter must comfortably exceed a normal fast-path fan-out, or the sweeper
// would race healthy cores and deliver everything twice (harmless, since delivery is
// idempotent, but wasteful). The worst-case extra delay after a crash is StaleAfter + pollEvery.
const (
	pollEvery  = 100 * time.Millisecond
	StaleAfter = 500 * time.Millisecond
	batchSize  = 100
)

// defaultGrace is how long a woken sweeper waits before claiming a just-committed row (ZL-M2b).
// The fast path normally finishes in a few ms; 500ms leaves it room so the sweeper only picks up
// rows whose core really died. The polling path uses the same age threshold.
const defaultGrace = 500 * time.Millisecond

// Sweeper delivers outbox rows that their core never got to. It is woken two ways:
// an optional LISTEN/NOTIFY path for the lab, and a periodic durable poll. Running cores
// use the poll so per-message notifications do not serialize Postgres commits.
type Sweeper struct {
	store      *store.Store
	fan        *fanout.Fanout
	staleAfter time.Duration

	// Grace is the wait between a commit notification and the sweep it triggers.
	Grace time.Duration

	mu      sync.Mutex
	pending bool // a notification-triggered sweep is already scheduled
}

// New builds a Sweeper. staleAfter 0 means "any row is stale" (used by tests).
func New(st *store.Store, fan *fanout.Fanout, staleAfter time.Duration) *Sweeper {
	return &Sweeper{store: st, fan: fan, staleAfter: staleAfter, Grace: defaultGrace}
}

// Listen keeps a LISTEN connection open until ctx ends, reconnecting after 1s if it drops.
// onReady (may be nil) is called the first time LISTEN is active.
func (s *Sweeper) Listen(ctx context.Context, onReady func()) {
	var once sync.Once
	ready := func() {
		if onReady != nil {
			once.Do(onReady)
		}
	}
	for ctx.Err() == nil {
		err := s.store.Listen(ctx, store.OutboxChannel, ready, func(string) { s.wake(ctx) })
		if ctx.Err() != nil {
			return
		}
		slog.Warn("outbox listener dropped; the poll still covers us, reconnecting", "err", err)
		select {
		case <-ctx.Done():
		case <-time.After(time.Second):
		}
	}
}

// wake schedules one sweep Grace from now, unless one is already scheduled. Coalescing is the
// point: 1,000 commits in a burst cause 1,000 notifications but one sweep, not 1,000.
// pending is cleared BEFORE sweeping, so a commit that lands during the sweep schedules the
// next one instead of being missed.
func (s *Sweeper) wake(ctx context.Context) {
	s.mu.Lock()
	if s.pending {
		s.mu.Unlock()
		return
	}
	s.pending = true
	s.mu.Unlock()
	time.AfterFunc(s.Grace, func() {
		s.mu.Lock()
		s.pending = false
		s.mu.Unlock()
		if ctx.Err() == nil {
			s.drain(ctx, s.Grace)
		}
	})
}

// Run polls every pollEvery until ctx ends. Each pass drains in batches, so a large backlog (for
// example after Redis was down for a minute) is cleared in one tick instead of 100 rows/sec.
// This is the guaranteed path; Listen only makes recovery faster.
func (s *Sweeper) Run(ctx context.Context) {
	t := time.NewTicker(pollEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		s.drain(ctx, s.staleAfter)
	}
}

// drain sweeps batch after batch of rows older than olderThan until a batch comes back short.
func (s *Sweeper) drain(ctx context.Context, olderThan time.Duration) {
	for {
		n, err := s.sweep(ctx, olderThan)
		if err != nil {
			slog.Warn("outbox sweep failed", "err", err)
		}
		if err != nil || n < batchSize {
			return
		}
	}
}

// SweepOnce claims one batch of rows older than the poll threshold, fans each out, and returns
// how many were delivered. A message whose fan-out fails stays in the outbox (backed off).
func (s *Sweeper) SweepOnce(ctx context.Context) (int, error) {
	return s.sweep(ctx, s.staleAfter)
}

// sweep is SweepOnce with an explicit age threshold: the poll uses staleAfter, a
// notification-triggered sweep uses Grace.
func (s *Sweeper) sweep(ctx context.Context, olderThan time.Duration) (int, error) {
	n, err := s.store.ClaimStale(ctx, olderThan, batchSize, func(m proto.Message) error {
		return s.fan.Deliver(ctx, m)
	})
	if n > 0 {
		slog.Info("outbox sweeper delivered messages whose fast path never ran", "count", n)
	}
	return n, err
}
