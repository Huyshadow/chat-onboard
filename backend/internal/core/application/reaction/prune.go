package reaction

import (
	"context"
	"fmt"
	"log/slog"
	"time"
)

// Observation-event retention (RC-30). The log is for catch-up, not history: counts live in
// message_reactions, and a device that missed more than the log keeps reloads them from message
// SYNC (EVENT_SYNC tells it with pruned_through). The floor is 7 days because the event row is
// also the op_id dedupe record: a client resends an unanswered op for at most 24 h, so a week
// leaves a wide margin before a late resend could count twice.
const (
	MinRetention = 7 * 24 * time.Hour
	// DefaultRetention is the window the core runs with: the floor itself (picked 16 Nov 2026).
	DefaultRetention = MinRetention
	// PruneEvery is how often the job looks. Events become prunable at a week, so once an hour
	// keeps the table within an hour of the window.
	PruneEvery = time.Hour
	// PruneBatch bounds one delete, so a backlog never holds locks for long.
	PruneBatch = 1000
)

// EventPruner is the part of FrameStore the prune job needs.
type EventPruner interface {
	PruneEvents(ctx context.Context, before time.Time, batch int) (int64, error)
}

// Pruner deletes observation events older than its retention. Every core runs one; two at once
// only race to delete the same prefix, which is harmless.
type Pruner struct {
	store     EventPruner
	retention time.Duration
	now       func() time.Time
}

// NewPruner refuses a retention under MinRetention: below it, op_id dedupe would end before a
// client's retries can.
func NewPruner(store EventPruner, retention time.Duration, now func() time.Time) (*Pruner, error) {
	if retention < MinRetention {
		return nil, fmt.Errorf("event retention %v is under the %v floor (RC-30)", retention, MinRetention)
	}
	return &Pruner{store: store, retention: retention, now: now}, nil
}

// Run prunes once at start, then every PruneEvery, until ctx ends.
func (p *Pruner) Run(ctx context.Context) {
	t := time.NewTicker(PruneEvery)
	defer t.Stop()
	for {
		n, err := p.PruneOnce(ctx)
		if err != nil && ctx.Err() == nil {
			slog.Warn("event prune failed", "pruned", n, "err", err)
		} else if n > 0 {
			slog.Info("events pruned", "count", n, "retention", p.retention)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// PruneOnce deletes batch after batch of events older than the retention until a batch comes
// back short, and returns how many went.
func (p *Pruner) PruneOnce(ctx context.Context) (int64, error) {
	before := p.now().Add(-p.retention)
	var total int64
	for ctx.Err() == nil {
		n, err := p.store.PruneEvents(ctx, before, PruneBatch)
		total += n
		if err != nil || n < PruneBatch {
			return total, err
		}
	}
	return total, ctx.Err()
}
