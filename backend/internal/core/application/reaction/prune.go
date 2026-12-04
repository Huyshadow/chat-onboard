package reaction

import (
	"context"
	"log/slog"
	"slices"
	"time"

	"github.com/huydang/backend/internal/domain/reaction"
)

// Retention job knobs: it runs hourly and deletes in batches of PruneBatch rows.
const (
	PruneEvery = time.Hour
	PruneBatch = 5000
)

// ReactLogPruner is the part of the react log the retention job needs: delete at most limit rows older
// than before and say how many went and which chats' watermarks moved.
type ReactLogPruner interface {
	PruneReactLog(ctx context.Context, before time.Time, limit int) (reaction.Pruned, error)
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
		r, err := p.PruneOnce(ctx)
		if err != nil && ctx.Err() == nil {
			slog.Warn("react log prune failed", "pruned", r.Rows, "err", err)
		} else if r.Rows > 0 {
			// chats: how many chats' react_pruned_seq this run moved; max_pruned_seq: the highest it set.
			slog.Info("react_log.retention", "pruned", r.Rows, "chats", len(r.Convs), "max_pruned_seq", r.MaxSeq,
				"retention", reaction.LogRetention)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// PruneOnce deletes what is older than the retention, PruneBatch rows at a time until a batch comes back
// short, and returns what went (also when a later batch failed): the rows summed, each chat whose
// watermark moved once (sorted), and the highest watermark set.
func (p *ReactLogPrune) PruneOnce(ctx context.Context) (reaction.Pruned, error) {
	before := p.now().Add(-reaction.LogRetention)
	var total reaction.Pruned
	seen := map[int64]bool{}
	add := func(b reaction.Pruned) {
		total.Rows += b.Rows
		total.MaxSeq = max(total.MaxSeq, b.MaxSeq)
		for _, c := range b.Convs {
			if !seen[c] {
				seen[c] = true
				total.Convs = append(total.Convs, c)
			}
		}
	}
	done := func(err error) (reaction.Pruned, error) {
		slices.Sort(total.Convs)
		return total, err
	}
	for ctx.Err() == nil {
		b, err := p.log.PruneReactLog(ctx, before, PruneBatch)
		add(b)
		if err != nil || b.Rows < PruneBatch {
			return done(err)
		}
	}
	return done(ctx.Err())
}
