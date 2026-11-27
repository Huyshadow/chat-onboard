package redis_test

import (
	"context"
	"testing"
	"time"

	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/testenv"
)

// TestAccountLimiterWindow (Ruling R4): one fixed window per user and second in Redis
// (rl:send:acct:{user}): up to the limit of messages pass, a batch that would go over is refused
// whole with the time left in the window and counts nothing, another user has their own window,
// and the next window starts at zero.
func TestAccountLimiterWindow(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	l := csredis.NewSendLimiter(rdb, 60, 300*time.Millisecond)
	for i := range 5 {
		if ok, _ := l.Take(ctx, "alice", 12); !ok {
			t.Fatalf("batch %d of 12 refused under the limit of 60", i)
		}
	}
	ok, wait := l.Take(ctx, "alice", 1)
	if ok || wait <= 0 || wait > 300*time.Millisecond {
		t.Fatalf("61st message: ok=%v wait=%s, want refused with the rest of the window", ok, wait)
	}
	if n, _ := rdb.Get(ctx, "rl:send:acct:alice").Int(); n != 60 {
		t.Fatalf("window count = %d, want 60 (a refused batch counts nothing)", n)
	}
	if ok, _ := l.Take(ctx, "bob", 12); !ok {
		t.Fatal("bob shares alice's window")
	}
	time.Sleep(wait + 20*time.Millisecond)
	if ok, _ := l.Take(ctx, "alice", 12); !ok {
		t.Fatal("the next window did not start at zero")
	}
}
