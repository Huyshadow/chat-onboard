package ring

import (
	"fmt"
	"math"
	"strconv"
	"testing"
)

// keys returns n user ids.
func keys(n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = fmt.Sprintf("user-%d", i)
	}
	return out
}

// moved counts keys whose owner differs between two placements.
func moved(ks []string, a, b func(string) string) int {
	n := 0
	for _, k := range ks {
		if a(k) != b(k) {
			n++
		}
	}
	return n
}

// TestAddingANodeMovesAboutOneNth (ZL-M7 A11, handbook ch09 "consistent hashing minimizes
// movement on membership change"): going from 4 to 5 CS nodes should move about 1/5 of the users
// with a ring, versus about 4/5 with hash % n, which is why % n is fine for the fixed 16
// sequencer partitions but wrong for anything whose membership changes.
func TestAddingANodeMovesAboutOneNth(t *testing.T) {
	ks := keys(20000)
	four := New(128, "cs-1", "cs-2", "cs-3", "cs-4")
	five := New(128, "cs-1", "cs-2", "cs-3", "cs-4", "cs-5")
	ringMoved := float64(moved(ks, four.Get, five.Get)) / float64(len(ks))
	modMoved := float64(moved(ks, modulo(4), modulo(5))) / float64(len(ks))
	if ringMoved > 0.27 {
		t.Errorf("ring moved %.0f%% of users adding a 5th node, want ≈20%%", ringMoved*100)
	}
	if modMoved < 0.7 {
		t.Errorf("modulo moved only %.0f%%; the comparison is broken", modMoved*100)
	}
	t.Logf("4→5 nodes: ring moved %.1f%%, hash %% n moved %.1f%%", ringMoved*100, modMoved*100)
}

// TestVirtualNodesEvenTheLoad: with one point per node, arcs are random lengths and one node
// can own twice its share; virtual nodes average that out. The spread with 128 vnodes must be far
// tighter than with 1.
func TestVirtualNodesEvenTheLoad(t *testing.T) {
	ks := keys(20000)
	spread := func(r *Ring) float64 {
		count := map[string]int{}
		for _, k := range ks {
			count[r.Get(k)]++
		}
		lo, hi := math.MaxInt, 0
		for _, n := range count {
			lo, hi = min(lo, n), max(hi, n)
		}
		return float64(hi) / float64(lo)
	}
	one := spread(New(1, "a", "b", "c", "d"))
	many := spread(New(128, "a", "b", "c", "d"))
	if many > 1.35 || many >= one {
		t.Errorf("max/min load: 1 vnode %.2f, 128 vnodes %.2f; want 128 vnodes ≤ 1.35 and tighter", one, many)
	}
	t.Logf("max/min load: 1 vnode %.2f, 128 vnodes %.2f", one, many)
}

// TestRemovingANodeOnlyMovesItsKeys: when cs-2 dies, only the users it served move; everyone
// else keeps their node (and their warm connection).
func TestRemovingANodeOnlyMovesItsKeys(t *testing.T) {
	ks := keys(5000)
	all := New(64, "cs-1", "cs-2", "cs-3")
	without := New(64, "cs-1", "cs-3")
	for _, k := range ks {
		if before := all.Get(k); before != "cs-2" && before != without.Get(k) {
			t.Fatalf("%s moved from %s although its node is still up", k, before)
		}
	}
}

// TestOrderFromWalksTheRing: a client that can't reach its home node tries the next nodes on the
// ring, each exactly once.
func TestOrderFromWalksTheRing(t *testing.T) {
	r := New(32, "a", "b", "c")
	order := r.Order("alice")
	if len(order) != 3 || order[0] != r.Get("alice") {
		t.Fatalf("order = %v, home = %s", order, r.Get("alice"))
	}
	seen := map[string]bool{}
	for _, n := range order {
		if seen[n] {
			t.Fatalf("order repeats %s: %v", n, order)
		}
		seen[n] = true
	}
}

// modulo is the placement consistent hashing replaces, kept for the comparison in the tests.
func modulo(n int) func(string) string {
	return func(key string) string { return "cs-" + strconv.FormatUint(hash(key)%uint64(n)+1, 10) }
}
