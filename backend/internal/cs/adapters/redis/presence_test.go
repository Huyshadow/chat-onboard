package redis_test

import (
	"context"
	"testing"

	redisadapter "github.com/huydang/backend/internal/core/adapters/redis"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/testenv"
)

// TestUnregisterFromStaleNode: bob's laptop drops off cs-2 and reconnects to cs-1. cs-2
// notices the dead socket a few seconds later and cleans up. That cleanup must not erase the
// fresh cs-1 entry, or fan-out would think bob is offline while he is connected.
func TestUnregisterFromStaleNode(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	reg, seen := csredis.NewPresence(rdb), redisadapter.NewPresence(rdb)
	if err := reg.Register(ctx, "bob", "pc", "cs-2"); err != nil {
		t.Fatal(err)
	}
	if err := reg.Register(ctx, "bob", "pc", "cs-1"); err != nil {
		t.Fatal(err)
	}
	if err := reg.Unregister(ctx, "bob", "pc", "cs-2"); err != nil {
		t.Fatal(err)
	}
	got, err := seen.Lookup(ctx, "bob")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].Node != "cs-1" {
		t.Fatalf("sessions = %+v, want bob/pc on cs-1", got)
	}
	if err := reg.Unregister(ctx, "bob", "pc", "cs-1"); err != nil {
		t.Fatal(err)
	}
	if got, _ := seen.Lookup(ctx, "bob"); len(got) != 0 {
		t.Fatalf("sessions = %+v, want none", got)
	}
}

// TestLatePingDoesNotSteal (ZL-M6, audit C5): bob's pc moved from cs-1 to cs-2, but a PING that
// sat behind a slow SEND on the dead cs-1 socket arrives after the move. It must not point bob
// back at cs-1, and cs-1's cleanup must then leave the cs-2 entry alone. A Refresh with nothing
// there (the entry expired) recreates it: the socket is alive.
func TestLatePingDoesNotSteal(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	reg, seen := csredis.NewPresence(rdb), redisadapter.NewPresence(rdb)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(reg.Register(ctx, "bob", "pc", "cs-2"))
	must(reg.Refresh(ctx, "bob", "pc", "cs-1"))
	must(reg.Unregister(ctx, "bob", "pc", "cs-1"))
	if got, _ := seen.Lookup(ctx, "bob"); len(got) != 1 || got[0].Node != "cs-2" {
		t.Fatalf("after a late PING on cs-1: %+v, want bob/pc on cs-2", got)
	}
	must(reg.Unregister(ctx, "bob", "pc", "cs-2"))
	must(reg.Refresh(ctx, "bob", "pc", "cs-2"))
	if got, _ := seen.Lookup(ctx, "bob"); len(got) != 1 || got[0].Node != "cs-2" {
		t.Fatalf("refresh of an expired entry: %+v, want bob/pc on cs-2", got)
	}
}
