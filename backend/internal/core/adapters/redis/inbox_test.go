package redis

import (
	"context"
	"testing"

	"github.com/huydang/backend/internal/testenv"
)

// TestReadCursorOnlyMovesForward covers Review Focus #5. The phone sends READ 10, the
// laptop's older READ 5 arrives late. A plain SET would make 5 messages "unread" again.
func TestReadCursorOnlyMovesForward(t *testing.T) {
	ctx := context.Background()
	ib := NewInbox(testenv.Redis(t))
	must(t, ib.Bump(ctx, "bob", 1, 12, 1000))
	must(t, ib.MarkRead(ctx, "bob", 1, 10))
	must(t, ib.MarkRead(ctx, "bob", 1, 5))

	items, err := ib.List(ctx, "bob", 10)
	must(t, err)
	if len(items) != 1 || items[0].ReadID != 10 || items[0].Unread != 0 {
		t.Fatalf("items = %+v, want read id 10 (unread is counted by the InboxService)", items)
	}
}

// TestBumpIgnoresOlderSeq: fan-out may be replayed (at-least-once), so an old pointer
// arriving after a newer one must not move last_seq backwards.
func TestBumpIgnoresOlderSeq(t *testing.T) {
	ctx := context.Background()
	ib := NewInbox(testenv.Redis(t))
	must(t, ib.Bump(ctx, "bob", 1, 7, 2000))
	must(t, ib.Bump(ctx, "bob", 1, 3, 1000))
	must(t, ib.Bump(ctx, "bob", 2, 1, 1500))

	items, err := ib.List(ctx, "bob", 10)
	must(t, err)
	if len(items) != 2 || items[0].ConvID != 1 || items[0].LastServerID != 7 || items[1].ConvID != 2 {
		t.Fatalf("items = %+v, want conv 1 (last 7) first, then conv 2", items)
	}
}

// must fails the test on a non-nil error.
func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// TestQueuedBumpAndMarkReadMatchDirectCalls: fan-out bumps every member through one pipeline.
// The queued forms must apply the same rules as Bump/MarkRead (newest-wins ordering, last_seq
// never backwards, read cursor never backwards) or a batched fan-out would corrupt the sidebar.
func TestQueuedBumpAndMarkReadMatchDirectCalls(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	ib := NewInbox(rdb)
	pipe := rdb.Pipeline()
	ib.QueueBump(ctx, pipe, "bob", 1, 9, 2000)
	ib.QueueBump(ctx, pipe, "bob", 1, 4, 1000)
	ib.QueueBump(ctx, pipe, "bob", 2, 1, 1500)
	ib.QueueMarkRead(ctx, pipe, "bob", 1, 6)
	ib.QueueMarkRead(ctx, pipe, "bob", 1, 2)
	if _, err := pipe.Exec(ctx); err != nil {
		t.Fatal(err)
	}
	items, err := ib.List(ctx, "bob", 10)
	must(t, err)
	if len(items) != 2 || items[0].ConvID != 1 || items[0].LastServerID != 9 || items[0].ReadID != 6 || items[0].Unread != 0 || items[1].ConvID != 2 {
		t.Fatalf("items = %+v, want conv 1 last 9 read 6, then conv 2", items)
	}
}
