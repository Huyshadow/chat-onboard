package authsvc

import (
	"context"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/testenv"
)

// TestAnnounceMarksThenPublishes: one call leaves the deny key (with a TTL of at most the access
// token's lifetime plus a minute) and delivers the session id on the kick channel.
func TestAnnounceMarksThenPublishes(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	sub := rdb.Subscribe(ctx, proto.ChannelAuthRevoked)
	defer sub.Close()
	if _, err := sub.Receive(ctx); err != nil { // subscription confirmed before we publish
		t.Fatal(err)
	}
	if err := Announce(ctx, rdb, "sid-1"); err != nil {
		t.Fatal(err)
	}
	m, err := sub.ReceiveMessage(ctx)
	if err != nil || m.Channel != "auth:revoked" || m.Payload != "sid-1" {
		t.Fatalf("kick = %+v, %v", m, err)
	}
	ttl, err := rdb.TTL(ctx, RevokedKey("sid-1")).Result()
	if err != nil || ttl <= 0 || ttl > 960*time.Second {
		t.Fatalf("auth:revoked:sid-1 ttl = %v, %v; want 0 < ttl <= 960s", ttl, err)
	}
	if RevokedKey("sid-1") != "auth:revoked:sid-1" {
		t.Fatalf("RevokedKey = %q", RevokedKey("sid-1"))
	}
}

// TestAnnounceFailsWhenRedisIsDown: a kick that did not reach Redis must not look sent.
func TestAnnounceFailsWhenRedisIsDown(t *testing.T) {
	rdb := testenv.Redis(t)
	rdb.Close()
	if err := Announce(context.Background(), rdb, "sid-2"); err == nil {
		t.Fatal("Announce succeeded with a closed Redis client")
	}
}
