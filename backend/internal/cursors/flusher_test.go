package cursors

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/store"
)

// fakeSaver records every SaveCursors call so a test can count round trips.
type fakeSaver struct {
	mu    sync.Mutex
	calls [][]store.Cursor
	fail  error
}

func (f *fakeSaver) SaveCursors(_ context.Context, cs []store.Cursor) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.fail != nil {
		return f.fail
	}
	f.calls = append(f.calls, append([]store.Cursor(nil), cs...))
	return nil
}

func (f *fakeSaver) saved() [][]store.Cursor {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([][]store.Cursor(nil), f.calls...)
}

// TestFlusherCoalesces: a reader marking every message of a busy conversation costs one row
// write per tick, not one per message.
func TestFlusherCoalesces(t *testing.T) {
	fs := &fakeSaver{}
	f := newWith(fs, time.Hour)
	for i := int64(1); i <= 100; i++ {
		f.Mark(store.Cursor{ConvID: 1, User: "bob", Delivered: i, Read: i / 2})
	}
	if err := f.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	calls := fs.saved()
	if len(calls) != 1 || len(calls[0]) != 1 {
		t.Fatalf("SaveCursors calls = %+v, want one call with one cursor", calls)
	}
	if want := (store.Cursor{ConvID: 1, User: "bob", Delivered: 100, Read: 50}); calls[0][0] != want {
		t.Fatalf("saved %+v, want the max of each field %+v", calls[0][0], want)
	}
	// Nothing new was marked: the next flush has nothing to write.
	if err := f.Flush(context.Background()); err != nil || len(fs.saved()) != 1 {
		t.Fatalf("second flush: err %v, calls %d, want no call", err, len(fs.saved()))
	}
}

// TestFlusherMarkKeepsMaxPerField: an older mark never lowers a field, and the two fields are
// merged independently.
func TestFlusherMarkKeepsMaxPerField(t *testing.T) {
	fs := &fakeSaver{}
	f := newWith(fs, time.Hour)
	f.Mark(store.Cursor{ConvID: 1, User: "bob", Delivered: 9, Read: 0})
	f.Mark(store.Cursor{ConvID: 1, User: "bob", Delivered: 4, Read: 3})
	if err := f.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := fs.saved()[0][0]; got.Delivered != 9 || got.Read != 3 {
		t.Fatalf("saved %+v, want delivered 9 read 3", got)
	}
}

// TestFlusherRetriesAfterError: a failed save keeps the batch, merged with whatever was marked
// meanwhile, so the next tick retries instead of losing receipts.
func TestFlusherRetriesAfterError(t *testing.T) {
	fs := &fakeSaver{fail: errors.New("postgres down")}
	f := newWith(fs, time.Hour)
	f.Mark(store.Cursor{ConvID: 1, User: "bob", Delivered: 5, Read: 2})
	if err := f.Flush(context.Background()); err == nil {
		t.Fatal("flush error swallowed")
	}
	f.Mark(store.Cursor{ConvID: 1, User: "bob", Delivered: 6, Read: 1})
	fs.mu.Lock()
	fs.fail = nil
	fs.mu.Unlock()
	if err := f.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	calls := fs.saved()
	if len(calls) != 1 || calls[0][0] != (store.Cursor{ConvID: 1, User: "bob", Delivered: 6, Read: 2}) {
		t.Fatalf("calls = %+v, want one retry holding delivered 6 read 2", calls)
	}
}

// TestFlusherFinalFlushOnStop: cancelling Run's context still writes what was marked after the
// last tick, so a graceful shutdown loses no receipt.
func TestFlusherFinalFlushOnStop(t *testing.T) {
	fs := &fakeSaver{}
	f := newWith(fs, time.Hour) // the ticker never fires: only the final flush can save it
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { f.Run(ctx); close(done) }()
	f.Mark(store.Cursor{ConvID: 1, User: "bob", Delivered: 8, Read: 8})
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after cancel")
	}
	calls := fs.saved()
	if len(calls) != 1 || calls[0][0] != (store.Cursor{ConvID: 1, User: "bob", Delivered: 8, Read: 8}) {
		t.Fatalf("calls = %+v, want the final flush", calls)
	}
}

// TestFlusherTicks: between ticks nothing is written; a tick writes what was marked.
func TestFlusherTicks(t *testing.T) {
	fs := &fakeSaver{}
	f := newWith(fs, 10*time.Millisecond)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { f.Run(ctx); close(done) }()
	defer func() { cancel(); <-done }()
	f.Mark(store.Cursor{ConvID: 1, User: "bob", Delivered: 1})
	deadline := time.Now().Add(5 * time.Second)
	for len(fs.saved()) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("no flush within 5s of a 10ms tick")
		}
		time.Sleep(5 * time.Millisecond)
	}
}
