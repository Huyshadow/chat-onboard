package reaction

import (
	"context"
	"log/slog"
	"time"

	"github.com/huydang/backend/internal/domain/reaction"
)

// Retention job knobs: it runs hourly and deletes in batches of PruneBatch rows.
const (
	PruneEvery = time.Hour
	PruneBatch = 5000
)

// ReactLogPruner is the part of the react log the retention job needs: delete at most limit rows older
// than before and say how many went.
type ReactLogPruner interface {
	PruneReactLog(ctx context.Context, before time.Time, limit int) (int64, error)
}

// ReactLogPrune is the react log retention job: react_ops rows older than
// reaction.LogRetention (7 days) are deleted, the old end of every chat's log (the log read answers a
// cursor older than what is left with RESYNC_REQUIRED). Each run that deleted rows logs
// react_log.retention. Every core runs one; two at once only delete the same rows twice, which is
// harmless.
type ReactLogPrune struct {
	log ReactLogPruner
	now func() time.Time
}

// NewReactLogPrune builds the job.
func NewReactLogPrune(log ReactLogPruner, now func() time.Time) *ReactLogPrune {
	return &ReactLogPrune{log: log, now: now}
}

// Run prunes once at start, then every PruneEvery, until ctx ends.
func (p *ReactLogPrune) Run(ctx context.Context) {
	t := time.NewTicker(PruneEvery)
	defer t.Stop()
	for {
		n, err := p.PruneOnce(ctx)
		if err != nil && ctx.Err() == nil {
			slog.Warn("react log prune failed", "pruned", n, "err", err)
		} else if n > 0 {
			slog.Info("react_log.retention", "pruned", n, "retention", reaction.LogRetention)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// PruneOnce deletes what is older than the retention, PruneBatch rows at a time until a batch comes back
// short, and returns how many rows went (also when a later batch failed).
func (p *ReactLogPrune) PruneOnce(ctx context.Context) (int64, error) {
	before := p.now().Add(-reaction.LogRetention)
	var total int64
	for ctx.Err() == nil {
		n, err := p.log.PruneReactLog(ctx, before, PruneBatch)
		total += n
		if err != nil || n < PruneBatch {
			return total, err
		}
	}
	return total, ctx.Err()
}
