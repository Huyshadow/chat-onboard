package stats

import (
	"context"
	"errors"
	"testing"
	"time"
)

// TestPauseStopsOnCancel: Restore waits between polls with pause. A cancelled ctx must end the
// wait with ctx's error at once, or a core shutting down would sit out the poll gap and then
// keep polling; an open ctx waits the full duration and returns nil.
func TestPauseStopsOnCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	start := time.Now()
	if err := pause(ctx, time.Minute); !errors.Is(err, context.Canceled) || time.Since(start) > 5*time.Second {
		t.Fatalf("pause on a cancelled ctx = %v after %v, want context.Canceled at once", err, time.Since(start))
	}
	start = time.Now()
	if err := pause(context.Background(), 50*time.Millisecond); err != nil || time.Since(start) < 50*time.Millisecond {
		t.Fatalf("pause on an open ctx = %v after %v, want nil after the duration", err, time.Since(start))
	}
}
