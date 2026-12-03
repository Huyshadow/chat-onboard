package reaction

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/domain/reaction"
)

type fakePrune struct {
	batches []int64 // rows each call deletes
	calls   int
	before  time.Time
	limit   int
}

func (f *fakePrune) PruneReactLog(_ context.Context, before time.Time, limit int) (int64, error) {
	f.before, f.limit = before, limit
	n := f.batches[f.calls]
	f.calls++
	return n, nil
}

// TestReactLogPruneCutoffAndBatches: the cut-off is now - 7 days; full batches of 5000 repeat until one is short.
func TestReactLogPruneCutoffAndBatches(t *testing.T) {
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	f := &fakePrune{batches: []int64{PruneBatch, PruneBatch, 17}}
	n, err := NewReactLogPrune(f, func() time.Time { return now }).PruneOnce(context.Background())
	if err != nil || n != 2*PruneBatch+17 || f.calls != 3 {
		t.Fatalf("PruneOnce = %d, %v after %d calls, want %d after 3", n, err, f.calls, 2*PruneBatch+17)
	}
	if !f.before.Equal(now.Add(-reaction.LogRetention)) || f.limit != PruneBatch {
		t.Fatalf("before = %v, limit = %d", f.before, f.limit)
	}
	if reaction.LogRetention != 7*24*time.Hour || PruneBatch != 5000 || PruneEvery != time.Hour {
		t.Fatalf("knobs: %v %d %v", reaction.LogRetention, PruneBatch, PruneEvery)
	}
}

// TestReactLogPruneLogsRetention: a run that deleted rows leaves one react_log.retention line with the
// count and the retention; a run that deleted nothing is silent.
func TestReactLogPruneLogsRetention(t *testing.T) {
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prev) })

	run := func(batches ...int64) {
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() {
			NewReactLogPrune(&fakePrune{batches: batches}, time.Now).Run(ctx)
			close(done)
		}()
		time.Sleep(50 * time.Millisecond) // Run prunes once at start, then waits an hour
		cancel()
		<-done
	}
	run(0)
	if buf.Len() != 0 {
		t.Fatalf("a run that deleted nothing wrote:\n%s", buf.String())
	}
	run(17)
	if out := buf.String(); !strings.Contains(out, "msg=react_log.retention") || !strings.Contains(out, "pruned=17") || !strings.Contains(out, "retention=168h0m0s") {
		t.Fatalf("react_log.retention line missing or wrong:\n%s", out)
	}
}
