package cli

import (
	"fmt"
	"slices"
	"testing"
)

// TestDialOrderRing (ZL-M7 A11): with --cs-pick ring every device has one stable home CS and
// the full list as fallback; without it the order is exactly what the user typed.
func TestDialOrderRing(t *testing.T) {
	addrs := []string{"a:1", "b:1", "c:1"}
	if got := dialOrder(Options{Addrs: addrs}); !slices.Equal(got, addrs) {
		t.Fatalf("default order = %v, want as given", got)
	}
	o := Options{Addrs: addrs, RingPick: true, User: "alice", Device: "phone"}
	first, again := dialOrder(o), dialOrder(o)
	if !slices.Equal(first, again) || len(first) != 3 {
		t.Fatalf("ring order not stable or incomplete: %v / %v", first, again)
	}
	homes := map[string]bool{}
	for i := range 50 {
		homes[dialOrder(Options{Addrs: addrs, RingPick: true, User: fmt.Sprint("u", i), Device: "d"})[0]] = true
	}
	if len(homes) != 3 {
		t.Fatalf("50 users landed on %d CS nodes, want all 3 used", len(homes))
	}
}
