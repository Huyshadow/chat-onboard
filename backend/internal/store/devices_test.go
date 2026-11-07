package store

import (
	"context"
	"testing"
)

// TestDevicesListsWithoutPopping: Devices (the safety-number input) returns every published
// device of the user in device order, never another user's, and must not consume prekeys.
func TestDevicesListsWithoutPopping(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	publish(t, st, "bob", "pc", 3)
	publish(t, st, "bob", "phone", 2)
	publish(t, st, "alice", "phone", 1)
	devs, err := st.Devices(ctx, "bob")
	if err != nil || len(devs) != 2 || devs[0].Device != "pc" || devs[1].Device != "phone" || devs[0].User != "bob" {
		t.Fatalf("Devices(bob) = %+v (%v), want pc then phone", devs, err)
	}
	if string(devs[0].IKSig) != "sig-pc" || devs[0].SPKID != 1 {
		t.Fatalf("device keys not round-tripped: %+v", devs[0])
	}
	if n, _ := st.PreKeyCount(ctx, "bob", "pc"); n != 3 {
		t.Fatalf("Devices consumed prekeys: %d left, want 3", n)
	}
	if none, err := st.Devices(ctx, "nobody"); err != nil || len(none) != 0 {
		t.Fatalf("Devices(nobody) = %+v (%v), want empty", none, err)
	}
}
