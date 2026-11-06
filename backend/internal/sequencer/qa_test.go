package sequencer

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/huydang/backend/internal/store"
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

// TestForgetDropsOnlyThatPartition: a core that lost partition p must drop p's cached counters
// (someone else wrote meanwhile) but keep the other partitions' counters.
func TestForgetDropsOnlyThatPartition(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	s := New(st)
	for _, conv := range []int64{1, 2} {
		in := store.NewMessage{ConvID: conv, SenderUser: "alice", SenderDevice: "phone", ClientMsgID: fmt.Sprint("f-", conv), Body: "x"}
		if _, _, err := s.Append(ctx, conv, in); err != nil {
			t.Fatal(err)
		}
	}
	s.Forget(PartitionOf(1))
	if _, ok := s.convs[1]; ok {
		t.Fatal("Forget left the counter of a conversation in the forgotten partition")
	}
	if _, ok := s.convs[2]; !ok {
		t.Fatal("Forget dropped a counter of another partition")
	}
}

// TestRunEvictionEvictsIdleThenStops: the background loop must evict an idle conversation's
// counter by itself (the map used to grow forever) and stop when ctx ends.
func TestRunEvictionEvictsIdleThenStops(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	s := New(st)
	in := store.NewMessage{ConvID: 1, SenderUser: "alice", SenderDevice: "phone", ClientMsgID: "r", Body: "x"}
	if _, _, err := s.Append(ctx, 1, in); err != nil {
		t.Fatal(err)
	}
	rctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { defer close(done); s.RunEviction(rctx, 100*time.Millisecond) }()
	testenv.Eventually(t, 10*time.Second, "the idle counter to be evicted", func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		return len(s.convs) == 0
	})
	cancel()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("RunEviction did not return after cancel")
	}
}
