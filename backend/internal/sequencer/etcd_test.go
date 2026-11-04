package sequencer

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/huydang/backend/internal/store"
	"github.com/huydang/backend/internal/testenv"
)

// etcdLeases builds a lease manager on etcd under a key prefix of this test's own, so tests (and
// a demo using /zalo/seq/) never see each other's keys.
func etcdLeases(t *testing.T, prefix, node string) *Leases {
	t.Helper()
	b := newEtcdBackend(testenv.EtcdURL(t), prefix)
	return newLeases(testenv.Redis(t), b, node, "http://"+node, nil)
}

// testPrefix is a fresh etcd key prefix.
func testPrefix(t *testing.T) string {
	return fmt.Sprintf("/zalo-test/%s/%d/", t.Name(), time.Now().UnixNano())
}

// TestEtcdEpochsOnlyGrow (ZL-M8 A16, handbook ch10 "fencing token"): core-1 takes partition 0;
// core-2 can't while it is held; after core-1 releases, core-2 takes it with a HIGHER epoch,
// taken from etcd's Raft-agreed revision, and every etcd epoch sits above any Redis-era epoch.
func TestEtcdEpochsOnlyGrow(t *testing.T) {
	ctx := context.Background()
	prefix := testPrefix(t)
	l1, l2 := etcdLeases(t, prefix, "core-1"), etcdLeases(t, prefix, "core-2")
	e1, ok, err := l1.TryAcquire(ctx, 0)
	if err != nil || !ok || e1 <= EtcdEpochBase {
		t.Fatalf("core-1 acquire: %d %v %v", e1, ok, err)
	}
	if _, ok, _ := l2.TryAcquire(ctx, 0); ok {
		t.Fatal("core-2 took a partition core-1 holds")
	}
	if o, ok, _ := l2.Owner(ctx, 0); !ok || o.Node != "core-1" || o.Epoch != e1 {
		t.Fatalf("owner = %+v %v, want core-1 at %d", o, ok, e1)
	}
	l1.Release(ctx)
	e2, ok, err := l2.TryAcquire(ctx, 0)
	if err != nil || !ok || e2 <= e1 {
		t.Fatalf("core-2 after release: %d %v %v, want an epoch above %d", e2, ok, err, e1)
	}
}

// TestEtcdPausedOwnerIsFenced (ZL-M8 A16, the split-brain drill): core-1 holds partition 1 and
// freezes (it stops sending keep-alives). etcd expires its lease and deletes its keys, core-2
// takes the partition and commits a message. When core-1 wakes it still BELIEVES it owns the
// partition; its write is refused by Postgres' fencing check, and its next renewal finds the key
// gone, so it drops the partition. No message from the frozen owner lands after the new one's.
func TestEtcdPausedOwnerIsFenced(t *testing.T) {
	ctx := context.Background()
	prefix := testPrefix(t)
	st, err := store.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	l1, l2 := etcdLeases(t, prefix, "core-1"), etcdLeases(t, prefix, "core-2")
	old, ok, err := l1.TryAcquire(ctx, 1)
	if err != nil || !ok {
		t.Fatal(err)
	}
	// core-1 freezes: no Tick, so no keep-alive. Wait for etcd to expire its lease.
	testenv.Eventually(t, 3*LeaseTTL, "core-2 to take the partition after core-1's lease expired", func() bool {
		_, ok, _ := l2.TryAcquire(ctx, 1)
		return ok
	})
	newer, _ := l2.Epoch(1)
	msg := func(id string, epoch int64) store.NewMessage {
		return store.NewMessage{ConvID: 1, Seq: 1, Epoch: epoch, Partition: 1, SenderUser: "alice", SenderDevice: "phone", ClientMsgID: id, Body: "x"}
	}
	if _, _, err := st.Append(ctx, msg("new-owner", newer)); err != nil {
		t.Fatalf("new owner's append: %v", err)
	}
	if _, _, err := st.Append(ctx, msg("zombie", old)); !errors.Is(err, store.ErrFenced) {
		t.Fatalf("frozen owner's append after waking: %v, want ErrFenced", err)
	}
	l1.Tick(ctx) // core-1 wakes: its renewal fails and it drops the partition
	if _, held := l1.Epoch(1); held {
		t.Fatal("the frozen owner still believes it holds the partition after its first tick")
	}
}

// TestEtcdFairShare: the fair-share logic is backend-independent: two cores on etcd converge to
// 8/8 like on Redis (the live-core directory stays in Redis).
func TestEtcdFairShare(t *testing.T) {
	ctx := context.Background()
	prefix := testPrefix(t)
	l1, l2 := etcdLeases(t, prefix, "core-1"), etcdLeases(t, prefix, "core-2")
	testenv.Eventually(t, 15*time.Second, "8/8 on etcd", func() bool {
		l1.Tick(ctx)
		l2.Tick(ctx)
		return len(l1.Held()) == 8 && len(l2.Held()) == 8
	})
	l1.Release(ctx)
	l2.Release(ctx)
}
