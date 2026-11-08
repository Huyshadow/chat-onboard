package redis

import (
	"context"
	"fmt"
	"math/rand/v2"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/testenv"
)

// TestCheckNodeFree (ZL-M6, audit A4): two CSes with one --node name would both read
// cs:<node> and each drop the DELIVERs for sockets the other holds. A name with a live
// subscriber is refused; once that subscriber is gone (a kill -9 closes it) the name is free.
func TestCheckNodeFree(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	node := fmt.Sprintf("cs-claim-%d", rand.Int64()) // pub/sub is global across Redis DBs: never clash with a demo
	if err := CheckNodeFree(ctx, rdb, node); err != nil {
		t.Fatalf("a free name refused: %v", err)
	}
	sub := rdb.Subscribe(ctx, proto.ChannelIn(rdb.Options().DB, node))
	if _, err := sub.Receive(ctx); err != nil {
		t.Fatal(err)
	}
	if err := CheckNodeFree(ctx, rdb, node); err == nil {
		t.Fatal("a name with a live subscriber was not refused")
	}
	sub.Close()
	testenv.Eventually(t, 3*time.Second, "the name to be free again", func() bool { return CheckNodeFree(ctx, rdb, node) == nil })
}
