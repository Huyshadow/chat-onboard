package redis

import (
	"context"
	"testing"

	"github.com/huydang/backend/internal/testenv"
	goredis "github.com/redis/go-redis/v9"
)

// readCursor reads user's read cursor in conv (0 when never set).
func readCursor(t *testing.T, rdb *goredis.Client, user string, conv int64) int64 {
	t.Helper()
	v, err := rdb.Get(context.Background(), readKey(user, conv)).Result()
	if err == goredis.Nil {
		return 0
	}
	must(t, err)
	return toInt(v)
}

// TestReadCursorOnlyMovesForward covers Review Focus #5. The phone sends READ 10, the
// laptop's older READ 5 arrives late. A plain SET would make 5 messages "unread" again.
func TestReadCursorOnlyMovesForward(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	ib := NewInbox(rdb)
	must(t, ib.MarkRead(ctx, "bob", 1, 10))
	must(t, ib.MarkRead(ctx, "bob", 1, 5))
	if got := readCursor(t, rdb, "bob", 1); got != 10 {
		t.Fatalf("read cursor = %d, want 10", got)
	}
}

// must fails the test on a non-nil error.
func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// TestQueuedMarkReadMatchesDirectCall: fan-out moves the sender's read cursor through its one
// pipeline. The queued form must apply the same rule as MarkRead (never backwards).
func TestQueuedMarkReadMatchesDirectCall(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	ib := NewInbox(rdb)
	pipe := rdb.Pipeline()
	ib.QueueMarkRead(ctx, pipe, "bob", 1, 6)
	ib.QueueMarkRead(ctx, pipe, "bob", 1, 2)
	ib.QueueMarkRead(ctx, pipe, "bob", 2, 1)
	if _, err := pipe.Exec(ctx); err != nil {
		t.Fatal(err)
	}
	if one, two := readCursor(t, rdb, "bob", 1), readCursor(t, rdb, "bob", 2); one != 6 || two != 1 {
		t.Fatalf("read cursors = %d, %d; want 6 (never backwards) and 1", one, two)
	}
}
