package redis

import (
	"context"
	"testing"

	"github.com/huydang/backend/internal/contract/presence"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/testenv"
)

// TestQueueLookupInPipeline: fan-out looks up every member in one pipeline. The queued answer
// must list exactly the live devices, and a user with none must decode to an empty list, not an error.
func TestQueueLookupInPipeline(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	reg := csredis.NewPresence(rdb)
	if err := reg.Register(ctx, "bob", "phone", "cs-1"); err != nil {
		t.Fatal(err)
	}
	pipe := rdb.Pipeline()
	bob := queueLookup(ctx, pipe, "bob")
	nobody := queueLookup(ctx, pipe, "nobody")
	if _, err := pipe.Exec(ctx); err != nil {
		t.Fatal(err)
	}
	got, err := sessions(bob)
	if err != nil || len(got) != 1 || got[0] != (presence.Session{Device: "phone", Node: "cs-1"}) {
		t.Fatalf("bob = %+v %v", got, err)
	}
	if got, err := sessions(nobody); err != nil || len(got) != 0 {
		t.Fatalf("nobody = %+v %v, want empty", got, err)
	}
}
