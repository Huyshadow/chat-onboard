package redis

import (
	"context"
	"github.com/huydang/backend/internal/contract/presence"
	"os"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/testenv"
	"github.com/redis/go-redis/v9"
)

// TestDeliveryChannelsArePerRedisDB (found by `chat sim` next to `go test`): Redis pub/sub
// ignores SELECT, so two environments on one Redis server (the demo on DB 0, tests on DB 1)
// shared every cs:<node> channel. A test CS named cs-1 made the demo's cs-1 refuse to start, and
// a test core's fan-out reached the demo's sockets. A node's channel now names its DB: the same
// node name on another DB is neither "live" for the startup guard nor reached by its fan-out.
func TestDeliveryChannelsArePerRedisDB(t *testing.T) {
	ctx := context.Background()
	here := testenv.Redis(t)
	other := redis.NewClient(&redis.Options{Addr: os.Getenv("CHAT_REDIS"), DB: (testenv.TestRedisDB + 8) % 16})
	t.Cleanup(func() { other.Close() })

	sub := other.Subscribe(ctx, proto.ChannelIn(other.Options().DB, "cs-shared"))
	t.Cleanup(func() { sub.Close() })
	if _, err := sub.Receive(ctx); err != nil {
		t.Fatal(err)
	}
	if err := CheckNodeFree(ctx, here, "cs-shared"); err != nil {
		t.Fatalf("a CS on another Redis DB blocked this one: %v", err)
	}
	if err := CheckNodeFree(ctx, other, "cs-shared"); err == nil {
		t.Fatal("the guard must still refuse a second live cs-shared on the same DB")
	}

	here.Publish(ctx, presence.DeliveryChannel(here.Options().DB, "cs-shared"), "for this DB only")
	select {
	case m := <-sub.Channel():
		t.Fatalf("a publish on DB %d reached DB %d's CS: %q", here.Options().DB, other.Options().DB, m.Payload)
	case <-time.After(300 * time.Millisecond):
	}
	if proto.ChannelIn(0, "cs-1") != "cs:cs-1" {
		t.Fatal("DB 0 must keep the demo's channel names")
	}
}
