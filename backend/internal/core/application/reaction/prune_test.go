package reaction

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/domain/reaction"
)

type fakePrune struct {
	batches []int64   // rows each call deletes
	convs   [][]int64 // chats each call moves the watermark of (nil: none)
	calls   int
	before  time.Time
	limit   int
}

func (f *fakePrune) PruneReactLog(_ context.Context, before time.Time, limit int) (reaction.Pruned, error) {
	f.before, f.limit = before, limit
	p := reaction.Pruned{Rows: f.batches[f.calls]}
	if f.calls < len(f.convs) {
		p.Convs = f.convs[f.calls]
		for _, c := range p.Convs {
			p.MaxSeq = max(p.MaxSeq, c*4096) // any seq that grows with the chat
		}
	}
	f.calls++
	return p, nil
}

// TestReactLogPruneCutoffAndBatches: the cut-off is now - 7 days; full batches of 5000 repeat until one is short.
func TestReactLogPruneCutoffAndBatches(t *testing.T) {
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	f := &fakePrune{batches: []int64{PruneBatch, PruneBatch, 17}}
	p, err := NewReactLogPrune(f, func() time.Time { return now }).PruneOnce(context.Background())
	if err != nil || p.Rows != 2*PruneBatch+17 || f.calls != 3 {
		t.Fatalf("PruneOnce = %+v, %v after %d calls, want %d rows after 3", p, err, f.calls, 2*PruneBatch+17)
	}
	if !f.before.Equal(now.Add(-reaction.LogRetention)) || f.limit != PruneBatch {
		t.Fatalf("before = %v, limit = %d", f.before, f.limit)
	}
	if reaction.LogRetention != 7*24*time.Hour || PruneBatch != 5000 || PruneEvery != time.Hour {
		t.Fatalf("knobs: %v %d %v", reaction.LogRetention, PruneBatch, PruneEvery)
	}
}

// TestReactLogPruneLogsRetention: a run that deleted rows leaves one react_log.retention line with the
// count, how many chats' watermarks it moved (each chat once, across batches), the highest watermark it set
// and the retention; a run that deleted nothing is silent.
func TestReactLogPruneLogsRetention(t *testing.T) {
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prev) })

	run := func(f *fakePrune) {
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() {
			NewReactLogPrune(f, time.Now).Run(ctx)
			close(done)
		}()
		time.Sleep(50 * time.Millisecond) // Run prunes once at start, then waits an hour
		cancel()
		<-done
	}
	run(&fakePrune{batches: []int64{0}})
	if buf.Len() != 0 {
		t.Fatalf("a run that deleted nothing wrote:\n%s", buf.String())
	}
	// Two batches; chat 7 is in both and counts once. The highest watermark set is chat 9's.
	run(&fakePrune{batches: []int64{PruneBatch, 17}, convs: [][]int64{{7, 9}, {7}}})
	out := buf.String()
	for _, want := range []string{"msg=react_log.retention", fmt.Sprintf("pruned=%d", PruneBatch+17), "chats=2", fmt.Sprintf("max_pruned_seq=%d", 9*4096), "retention=168h0m0s"} {
		if !strings.Contains(out, want) {
			t.Fatalf("react_log.retention line lacks %s:\n%s", want, out)
		}
	}
}
