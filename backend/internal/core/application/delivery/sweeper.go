package delivery

import (
	"context"
	"log/slog"
	"sync"
	"time"
)

// The outbox sweeper is the safety net under the fast-path fan-out (ZL-M2).
//
// Normally the core that committed a message fans it out within milliseconds and deletes its
// outbox row. If that core dies between COMMIT and fan-out, the row stays. Every core runs a
// Sweeper; whichever gets there first claims the row (SKIP LOCKED) and delivers it. This is
// what an event bus buys you in the artifact (Kafka consumers replaying msg.committed), built
// from one table and a ticker.

// Defaults. StaleAfter must comfortably exceed a normal fast-path fan-out, or the sweeper
// would race healthy cores and deliver everything twice (harmless, since delivery is
// idempotent, but wasteful). The worst-case extra delay after a crash is StaleAfter + pollEvery.
//
// v1 (spec §10 F1, D4): 200 ms, down from 500 ms, so a redelivered push usually lands before a
// client's 500 ms gap timer fires a getDifference. A redelivery the client already has is dropped
// by pts on the CS (the reorder buffer) and again by the client.
const (
	pollEvery  = 100 * time.Millisecond
	StaleAfter = 200 * time.Millisecond
	BatchSize  = 100
)

// defaultGrace is how long a woken sweeper waits before claiming a just-committed row (ZL-M2b).
// The fast path normally finishes in a few ms; 200 ms (spec §10 F1) leaves it room so the sweeper
// only picks up rows whose core really died. The polling path uses the same age threshold.
const defaultGrace = 200 * time.Millisecond

// Sweeper delivers outbox rows that their core never got to. It is woken two ways:
// Wake, called by an optional LISTEN/NOTIFY adapter for the lab, and a periodic durable poll
// (Run). Running cores use the poll so per-message notifications do not serialize Postgres
// commits.
type Sweeper struct {
	outbox     StaleOutbox
	fan        *Fanout
	staleAfter time.Duration

	// Grace is the wait between a commit notification and the sweep it triggers.
	Grace time.Duration

	mu      sync.Mutex
	pending bool // a notification-triggered sweep is already scheduled
}

// NewSweeper builds a Sweeper. staleAfter 0 means "any row is stale" (used by tests).
func NewSweeper(s StaleOutbox, f *Fanout, staleAfter time.Duration) *Sweeper {
	return &Sweeper{outbox: s, fan: f, staleAfter: staleAfter, Grace: defaultGrace}
}

// Wake schedules one sweep Grace from now, unless one is already scheduled. Coalescing is the
// point: 1,000 commits in a burst cause 1,000 notifications but one sweep, not 1,000.
// pending is cleared BEFORE sweeping, so a commit that lands during the sweep schedules the
// next one instead of being missed.
func (s *Sweeper) Wake(ctx context.Context) {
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
			s.Drain(ctx, s.Grace)
		}
	})
}

// Pending reports whether a notification-triggered sweep is scheduled and has not started yet.
func (s *Sweeper) Pending() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pending
}

// Run polls every pollEvery until ctx ends. Each pass drains in batches, so a large backlog (for
// example after Redis was down for a minute) is cleared in one tick instead of 100 rows/sec.
// This is the guaranteed path; the notification wake-up only makes recovery faster.
func (s *Sweeper) Run(ctx context.Context) {
	t := time.NewTicker(pollEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		s.Drain(ctx, s.staleAfter)
	}
}

// Drain sweeps batch after batch of rows older than olderThan until a batch comes back short.
func (s *Sweeper) Drain(ctx context.Context, olderThan time.Duration) {
	for {
		n, err := s.sweep(ctx, olderThan)
		if err != nil {
			slog.Warn("outbox sweep failed", "err", err)
		}
		if err != nil || n < BatchSize {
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
	n, err := s.outbox.ClaimOutbox(ctx, olderThan, BatchSize, func(o Outboxed) error {
		if o.React != nil {
			return s.fan.DeliverReact(ctx, *o.React)
		}
		return s.fan.Deliver(ctx, o.Msg)
	})
	if n > 0 {
		slog.Info("outbox sweeper delivered messages whose fast path never ran", "count", n)
	}
	return n, err
}
