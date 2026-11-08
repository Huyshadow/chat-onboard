package redis

import (
	"context"
	"testing"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/testenv"
)

// TestReceiptCursorsMaxMerge (decisions 13-15): cursors only grow, read implies delivered, and
// each call reports where the cursors were, so the caller knows which seqs just changed.
func TestReceiptCursorsMaxMerge(t *testing.T) {
	ctx := context.Background()
	ib := NewInbox(testenv.Redis(t))

	mv, err := ib.MoveReceipts(ctx, "bob", 1, 10, 0)
	must(t, err)
	if mv != (appchat.CursorMove{DeliveredTo: 10}) || !mv.Moved() {
		t.Fatalf("first DELIVERED = %+v, want delivered 0→10", mv)
	}
	mv, err = ib.MoveReceipts(ctx, "bob", 1, 5, 0)
	must(t, err)
	if mv.Moved() || mv.DeliveredTo != 10 {
		t.Fatalf("late DELIVERED 5 = %+v, want no move, delivered stays 10", mv)
	}
	mv, err = ib.MoveReceipts(ctx, "bob", 1, 0, 12)
	must(t, err)
	if mv != (appchat.CursorMove{DeliveredFrom: 10, DeliveredTo: 12, ReadTo: 12}) {
		t.Fatalf("READ 12 = %+v, want delivered 10→12 and read 0→12", mv)
	}
	if lo, hi := mv.Range(); lo != 0 || hi != 12 {
		t.Fatalf("range = (%d, %d], want (0, 12]: seqs 1-10 just became read", lo, hi)
	}

	must(t, func() error { _, err := ib.MoveReceipts(ctx, "carol", 1, 3, 0); return err }())
	got, err := ib.Receipts(ctx, 1)
	must(t, err)
	want := []chat.ReceiptState{{ConvID: 1, User: "bob", DeliveredSeq: 12, ReadSeq: 12}, {ConvID: 1, User: "carol", DeliveredSeq: 3}}
	if len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("receipts = %+v, want %+v", got, want)
	}
}
