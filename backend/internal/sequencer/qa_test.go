package sequencer

import (
	"context"
	"testing"
	"time"

	"github.com/huydang/backend/internal/testenv"
)

// TestLeasesRunAcquiresAndStops: Run is the loop cmd/chat starts. It must tick immediately (a
// fresh core takes its partitions without waiting a RenewEvery) and return when ctx ends.
func TestLeasesRunAcquiresAndStops(t *testing.T) {
	rdb := testenv.Redis(t)
	l := NewLeases(rdb, "core-run", "http://run", nil)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); l.Run(ctx) }()
	testenv.Eventually(t, 10*time.Second, "Run to acquire every partition", func() bool { return len(l.Held()) == Partitions })
	cancel()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("Run did not return after cancel")
	}
	l.Release(context.Background())
}
