package redis

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/testenv"
)

// counts returns how many partitions each core holds, sorted, and fails if any partition has
// two holders: the one property rebalancing must never break.
func counts(t *testing.T, cores ...*appchat.OwnershipManager) []int {
	t.Helper()
	for p := range conversation.Partitions {
		holders := 0
		for _, c := range cores {
			if _, ok := c.Epoch(p); ok {
				holders++
			}
		}
		if holders > 1 {
			t.Fatalf("partition %d has %d holders", p, holders)
		}
	}
	out := make([]int, len(cores))
	for i, c := range cores {
		out[i] = len(c.Held())
	}
	slices.Sort(out)
	return out
}

// tickUntil ticks every core in turn until their sorted counts equal want.
func tickUntil(t *testing.T, want []int, rounds int, cores ...*appchat.OwnershipManager) {
	t.Helper()
	ctx := context.Background()
	for range rounds {
		for _, c := range cores {
			c.Tick(ctx)
		}
		if fmt.Sprint(counts(t, cores...)) == fmt.Sprint(want) {
			return
		}
	}
	t.Fatalf("after %d rounds: %v, want %v", rounds, counts(t, cores...), want)
}

// TestThreeCoresConverge (ZL-M6 WP2, audit A1): until ZL-M6 the first core to tick kept all 16
// partitions forever and a third core added no capacity. Three cores now settle at 6/5/5.
func TestThreeCoresConverge(t *testing.T) {
	rdb := testenv.Redis(t)
	a := newLeases(rdb, "core-a", "http://a", nil)
	b := newLeases(rdb, "core-b", "http://b", nil)
	c := newLeases(rdb, "core-c", "http://c", nil)
	a.Tick(context.Background()) // a starts alone and takes everything, as after a restart
	tickUntil(t, []int{5, 5, 6}, 10, a, b, c)
}

// TestRestartRebalances (ZL-M6 WP2): a core restarted after a crash used to own zero partitions
// until the other one died, so every "two cores" demo after the first was one sequencer plus one
// forwarder. Now it gets its 8 back, and epochs only grow across the hand-off.
func TestRestartRebalances(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	a := newLeases(rdb, "core-a", "http://a", nil)
	a.Tick(ctx)
	before, _ := a.Epoch(15)
	b := newLeases(rdb, "core-b", "http://b", nil)
	tickUntil(t, []int{8, 8}, 5, a, b)
	after, ok := b.Epoch(15)
	if !ok || after <= before {
		t.Fatalf("partition 15 moved to b with epoch %d (ok=%v), want > %d", after, ok, before)
	}
}

// TestSurvivorsTakeOver (ZL-M6 WP2): when one of three cores stops (crash: no release), its
// leases and its directory entry run out after appchat.LeaseTTL, and the two survivors split all 16.
func TestSurvivorsTakeOver(t *testing.T) {
	rdb := testenv.Redis(t)
	a := newLeases(rdb, "core-a", "http://a", nil)
	b := newLeases(rdb, "core-b", "http://b", nil)
	c := newLeases(rdb, "core-c", "http://c", nil)
	tickUntil(t, []int{5, 5, 6}, 10, a, b, c)
	ctx := context.Background()
	testenv.Eventually(t, 3*appchat.LeaseTTL, "the survivors to split 16 partitions 8/8", func() bool {
		a.Tick(ctx)
		b.Tick(ctx)
		time.Sleep(100 * time.Millisecond)
		return fmt.Sprint(counts(t, a, b)) == "[8 8]"
	})
}

// TestGracefulStopHandsOverAtOnce (ZL-M6 WP2): Release also leaves the directory, so the
// survivor's share becomes 16 on its very next tick, not one appchat.LeaseTTL later.
func TestGracefulStopHandsOverAtOnce(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	a := newLeases(rdb, "core-a", "http://a", nil)
	b := newLeases(rdb, "core-b", "http://b", nil)
	tickUntil(t, []int{8, 8}, 5, a, b)
	b.Release(ctx)
	a.Tick(ctx)
	if n := len(a.Held()); n != conversation.Partitions {
		t.Fatalf("after b released: a holds %d, want all %d", n, conversation.Partitions)
	}
}

// TestThirdCoreJoinsBalancedPair (ZL-M6, found by the e2e suite): two cores at 8/8, a third
// joins. Both shed to ceil (6) and the newcomer can only take the 4 left: 6/6/4, where nobody is
// above ceil and so nobody gave one up. A core above floor must hand one over while a live peer is
// below floor, until the split is 6/5/5.
func TestThirdCoreJoinsBalancedPair(t *testing.T) {
	rdb := testenv.Redis(t)
	a := newLeases(rdb, "core-a", "http://a", nil)
	b := newLeases(rdb, "core-b", "http://b", nil)
	tickUntil(t, []int{8, 8}, 5, a, b)
	c := newLeases(rdb, "core-c", "http://c", nil)
	c.Heartbeat(context.Background()) // c is live before a and b tick again, as when it starts between ticks
	tickUntil(t, []int{5, 5, 6}, 10, a, b, c)
}

// TestNoRegrabAfterHandOff (ZL-M6 review): with 16 over 3 cores a hand-off takes the giver from
// ceil to ceil-1, and its router's on-demand acquire used to take the still-free partition straight
// back before the newcomer ticked, every tick, forever. For two ticks after a hand-off the giver
// must leave that partition alone, on-demand and in its own Tick.
func TestNoRegrabAfterHandOff(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	a := newLeases(rdb, "core-a", "http://a", nil)
	b := newLeases(rdb, "core-b", "http://b", nil)
	tickUntil(t, []int{8, 8}, 5, a, b)
	c := newLeases(rdb, "core-c", "http://c", nil)
	c.Heartbeat(ctx)
	before := a.Held()
	a.Tick(ctx) // a sheds to ceil, then hands one more over for c
	a.Tick(ctx)
	// The partition a gave away is one it held before and no longer holds; the cooldown that
	// stops it re-grabbing is the policy's own (justHandedOff), observed here through behaviour.
	var given int = -1
	for _, p := range before {
		if _, ok := a.Epoch(p); !ok {
			given = p
		}
	}
	if given < 0 {
		t.Fatal("a handed nothing off")
	}
	if _, ok, _ := a.TryAcquireWithinShare(ctx, given); ok {
		t.Fatalf("a took partition %d straight back on demand", given)
	}
	a.Tick(ctx)
	if _, ok := a.Epoch(given); ok {
		t.Fatalf("a took partition %d straight back in its own tick", given)
	}
	tickUntil(t, []int{5, 5, 6}, 10, a, b, c)
}

// TestDirectoryIgnoresWallClockSkew (ZL-M7 A20, handbook ch10 "why should timeouts use a
// monotonic clock" / clocks across machines): core-2's clock runs an hour behind. If the
// directory scored entries with each core's own clock, core-2's entry would already be "expired"
// to everyone else and core-1 would take a full 16/16 share while core-2 still runs. Scored by
// Redis' clock, both see each other and split 8/8.
//
// What this pins, precisely: the directory must not use the core's clock seam (l.wall). It was
// written failing against a version that did (wall → score), then passed with Redis TIME. It
// can't catch a regression to a bare time.Now(): on one machine Redis and the host share a
// clock, so no single-host test can tell them apart (review #9).
func TestDirectoryIgnoresWallClockSkew(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	l1 := newLeases(rdb, "core-1", "http://1", nil)
	l2 := newLeases(rdb, "core-2", "http://2", nil, appchat.WithClock(func() time.Time { return time.Now().Add(-time.Hour) }))

	if err := l1.Heartbeat(ctx); err != nil {
		t.Fatal(err)
	}
	if err := l2.Heartbeat(ctx); err != nil {
		t.Fatal(err)
	}
	for name, l := range map[string]*appchat.OwnershipManager{"core-1": l1, "core-2": l2} {
		peers, err := l.LivePeers(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if len(peers) != 2 {
			t.Fatalf("%s sees %d live cores (%v), want 2 whatever the clocks say", name, len(peers), peers)
		}
	}
}
