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

	mv, err := ib.MoveReceipts(ctx, "bob", 1, 10, 0, 0)
	must(t, err)
	if mv != (appchat.CursorMove{DeliveredTo: 10}) || !mv.Moved() {
		t.Fatalf("first DELIVERED = %+v, want delivered 0→10", mv)
	}
	mv, err = ib.MoveReceipts(ctx, "bob", 1, 5, 0, 0)
	must(t, err)
	if mv.Moved() || mv.DeliveredTo != 10 {
		t.Fatalf("late DELIVERED 5 = %+v, want no move, delivered stays 10", mv)
	}
	mv, err = ib.MoveReceipts(ctx, "bob", 1, 0, 12, 777)
	must(t, err)
	if mv != (appchat.CursorMove{DeliveredFrom: 10, DeliveredTo: 12, ReadTo: 12, ReadAt: 777}) {
		t.Fatalf("READ 12 = %+v, want delivered 10→12 and read 0→12 at 777", mv)
	}
	if lo, hi := mv.Range(); lo != 0 || hi != 12 {
		t.Fatalf("range = (%d, %d], want (0, 12]: seqs 1-10 just became read", lo, hi)
	}

	// v1/3 R4: read_at (field t:<user>) moves only with read_id; a late READ leaves it.
	mv, err = ib.MoveReceipts(ctx, "bob", 1, 0, 11, 999)
	must(t, err)
	if mv.Moved() || mv.ReadAt != 777 {
		t.Fatalf("late READ 11 = %+v, want no move and read_at 777", mv)
	}
	must(t, func() error { _, err := ib.MoveReceipts(ctx, "carol", 1, 3, 0, 0); return err }())
	got, err := ib.Receipts(ctx, 1)
	must(t, err)
	want := []chat.ReceiptState{{ConvID: 1, User: "bob", DeliveredID: 12, ReadID: 12, ReadAt: 777}, {ConvID: 1, User: "carol", DeliveredID: 3}}
	if len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("receipts = %+v, want %+v", got, want)
	}
	// A real read_at is a 13-digit ms time: it must come back exact, not as a Lua float string.
	const now = int64(1795764814414)
	mv, err = ib.MoveReceipts(ctx, "bob", 1, 0, 13, now)
	must(t, err)
	got, err = ib.Receipts(ctx, 1)
	must(t, err)
	if mv.ReadAt != now || got[0].ReadAt != now {
		t.Fatalf("read_at = %d (move) / %d (snapshot), want %d", mv.ReadAt, got[0].ReadAt, now)
	}
}
