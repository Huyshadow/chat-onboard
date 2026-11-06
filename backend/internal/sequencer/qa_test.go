package sequencer

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/huydang/backend/internal/store"
	"github.com/huydang/backend/internal/testenv"
)

// TestNewEtcdLeasesUsesEtcdEpochs: the production constructor must wire the etcd backend (epochs
// above EtcdEpochBase), not the Redis one, or `--lease etcd` would silently run on Redis.
func TestNewEtcdLeasesUsesEtcdEpochs(t *testing.T) {
	ctx := context.Background()
	l := NewEtcdLeases(testenv.Redis(t), testenv.EtcdURL(t), "core-qa", "http://qa", nil)
	e, ok, err := l.TryAcquire(ctx, 15)
	if err != nil || !ok {
		t.Skipf("partition 15 in the shared /chat/seq/ namespace is taken or etcd is unhappy: %v %v", ok, err)
	}
	defer l.Release(ctx)
	if e <= EtcdEpochBase {
		t.Fatalf("epoch %d is not an etcd epoch (> %d)", e, EtcdEpochBase)
	}
	if o, ok, err := l.Owner(ctx, 15); err != nil || !ok || o.Node != "core-qa" || o.Epoch != e {
		t.Fatalf("Owner = %+v %v %v, want core-qa at %d", o, ok, err, e)
	}
}

// TestEtcdFencedDropsOurKey: after Postgres fences a write, the etcd backend must delete our lease
// key so the partition frees at once instead of after the TTL, and a second core can take it
// with a higher epoch.
func TestEtcdFencedDropsOurKey(t *testing.T) {
	ctx := context.Background()
	prefix := testPrefix(t)
	l1, l2 := etcdLeases(t, prefix, "core-1"), etcdLeases(t, prefix, "core-2")
	e1, ok, err := l1.TryAcquire(ctx, 4)
	if err != nil || !ok {
		t.Fatalf("acquire: %v %v", ok, err)
	}
	if err := l1.Fenced(ctx, 4, e1, e1+1); err != nil {
		t.Fatal(err)
	}
	if _, held := l1.Epoch(4); held {
		t.Fatal("core-1 still believes it owns the fenced partition")
	}
	if _, found, _ := l2.Owner(ctx, 4); found {
		t.Fatal("the fenced owner's etcd key is still there")
	}
	if e2, ok, _ := l2.TryAcquire(ctx, 4); !ok || e2 <= e1 {
		t.Fatalf("core-2 after the fence: %d %v, want an epoch above %d", e2, ok, e1)
	}
	l2.Release(ctx)
}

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
