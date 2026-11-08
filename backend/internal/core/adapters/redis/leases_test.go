package redis

import (
	"context"
	"testing"
	"time"

	goredis "github.com/redis/go-redis/v9"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/testenv"
)

// newLeases is an ownership manager with its leases and the live-core directory in Redis, the way
// cmd/chat wires them.
func newLeases(rdb *goredis.Client, node, addr string, onLost func(p int), opts ...appchat.OwnershipOption) *appchat.OwnershipManager {
	b := NewLeases(rdb)
	return appchat.NewOwnership(node, addr, b, b, onLost, opts...)
}

// TestLeaseHandover: core A grabs every partition, core B gets none while A is alive. When A
// shuts down cleanly and releases, B takes over with STRICTLY larger epochs, which is what
// lets Postgres fence any late write from A.
func TestLeaseHandover(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	a := newLeases(rdb, "core-a", "http://a", nil)
	b := newLeases(rdb, "core-b", "http://b", nil)

	a.Tick(ctx)
	b.Tick(ctx)
	for p := range conversation.Partitions {
		if _, ok := a.Epoch(p); !ok {
			t.Fatalf("A does not own partition %d", p)
		}
		if _, ok := b.Epoch(p); ok {
			t.Fatalf("B owns partition %d while A holds it", p)
		}
	}
	oldEpoch, _ := a.Epoch(3)
	owner, ok, err := b.Owner(ctx, 3)
	if err != nil || !ok || owner.Node != "core-a" || owner.Addr != "http://a" {
		t.Fatalf("Owner(3) = %+v ok=%v err=%v, want core-a", owner, ok, err)
	}

	a.Release(ctx)
	b.Tick(ctx)
	newEpoch, ok := b.Epoch(3)
	if !ok || newEpoch <= oldEpoch {
		t.Fatalf("B epoch = %d ok=%v, want > %d", newEpoch, ok, oldEpoch)
	}
}

// TestRenewFailsAfterTakeover: A's lease key was taken by B (simulating A frozen past the
// TTL). On A's next tick, renewal must fail and A must call onLost so its seq cache is dropped.
func TestRenewFailsAfterTakeover(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	var lost []int
	a := newLeases(rdb, "core-a", "http://a", func(p int) { lost = append(lost, p) })
	a.Tick(ctx)
	rdb.Set(ctx, ownerKey(5), "core-b|http://b|99", 0)

	a.Tick(ctx)
	if _, ok := a.Epoch(5); ok {
		t.Fatal("A still believes it owns partition 5")
	}
	if len(lost) != 1 || lost[0] != 5 {
		t.Fatalf("onLost calls = %v, want [5]", lost)
	}
}

// TestFencedKeepsNewerEpoch (ZL-M6, audit C4): a request read epoch E1, stalled, and was fenced.
// Meanwhile this core lost p and took it back under E2. Fenced must drop E1 only: throwing away
// E2 left the router answering "retry" for p until the lease TTL ran out.
func TestFencedKeepsNewerEpoch(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	lost := 0
	l := newLeases(rdb, "core-a", "http://a", func(int) { lost++ })
	e1, ok, err := l.TryAcquire(ctx, 3)
	if err != nil || !ok {
		t.Fatalf("acquire: %v %v", ok, err)
	}
	rdb.Del(ctx, ownerKey(3)) // the lease expired while the request was stalled
	e2, ok, err := l.TryAcquire(ctx, 3)
	if err != nil || !ok || e2 <= e1 {
		t.Fatalf("re-acquire: e2=%d ok=%v err=%v", e2, ok, err)
	}
	if err := l.Fenced(ctx, 3, e1, e1); err != nil {
		t.Fatal(err)
	}
	if e, ok := l.Epoch(3); !ok || e != e2 || lost != 0 {
		t.Fatalf("after a stale fence: epoch %d ok=%v lost=%d, want %d, true, 0", e, ok, lost, e2)
	}
	if o, found, _ := l.Owner(ctx, 3); !found || o.Epoch != e2 {
		t.Fatalf("redis lease = %+v found=%v, want epoch %d", o, found, e2)
	}
	if err := l.Fenced(ctx, 3, e2, e2+1); err != nil {
		t.Fatal(err)
	}
	if _, ok := l.Epoch(3); ok || lost != 1 {
		t.Fatalf("a fence of the current epoch must drop it: held=%v lost=%d", ok, lost)
	}
}

// TestLeasesRunAcquiresAndStops: Run is the loop cmd/chat starts. It must tick immediately (a
// fresh core takes its partitions without waiting a RenewEvery) and return when ctx ends.
func TestLeasesRunAcquiresAndStops(t *testing.T) {
	rdb := testenv.Redis(t)
	l := newLeases(rdb, "core-run", "http://run", nil)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); l.Run(ctx) }()
	testenv.Eventually(t, 10*time.Second, "Run to acquire every partition", func() bool { return len(l.Held()) == conversation.Partitions })
	cancel()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("Run did not return after cancel")
	}
	l.Release(context.Background())
}
