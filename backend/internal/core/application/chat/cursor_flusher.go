// CursorFlusher writes receipt cursors to Postgres in batches (ZL-M9 RC-15).
//
// Redis stays the live store for receipts (the Cursors port): fast, and a max-merge there needs no
// owner. But Redis forgets on a flush or a failover, so the cursors are also kept in
// conv_members. Writing one row per DELIVERED/READ would put a Postgres UPDATE on the hottest
// path (one message in a 200-member group brings ~320 of them), so the receipt use case only Marks a
// cursor here and a ticker writes the latest value of each, one statement per tick.
package chat

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
)

// CursorSaver is the one storage method the flusher needs: a max-merge of cursors into durable
// storage. The Postgres adapter satisfies it; tests count calls through a fake.
type CursorSaver interface {
	SaveCursors(ctx context.Context, cs []chat.ReceiptState) error
}

type cursorKey struct {
	conv int64
	user string
}

// finalFlushTimeout bounds the flush at shutdown. It runs on a detached context because the one
// Run was given is already cancelled by then.
const cursorFinalFlushTimeout = 5 * time.Second

// CursorFlusher coalesces cursor moves and saves them every tick. Safe for concurrent use.
type CursorFlusher struct {
	st    CursorSaver
	every time.Duration

	mu      sync.Mutex
	pending map[cursorKey]chat.ReceiptState
}

// NewCursorFlusher returns a CursorFlusher that saves to st every `every` once Run is started.
func NewCursorFlusher(st CursorSaver, every time.Duration) *CursorFlusher {
	return &CursorFlusher{st: st, every: every, pending: map[cursorKey]chat.ReceiptState{}}
}

// Mark records that a cursor moved. Both cursors only go forward, so Mark keeps the larger of
// each field: 100 marks for one member between ticks become one row write.
func (f *CursorFlusher) Mark(c chat.ReceiptState) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.merge(c)
}

// merge max-merges c into pending; the caller holds f.mu.
func (f *CursorFlusher) merge(c chat.ReceiptState) {
	k := cursorKey{c.ConvID, c.User}
	cur := f.pending[k]
	cur.ConvID, cur.User = c.ConvID, c.User
	cur.DeliveredID = max(cur.DeliveredID, c.DeliveredID)
	cur.ReadID = max(cur.ReadID, c.ReadID)
	cur.ReadAt = max(cur.ReadAt, c.ReadAt)
	f.pending[k] = cur
}

// Flush saves everything marked since the last flush in one SaveCursors call. On an error the
// batch is merged back (with anything marked meanwhile), so the next tick retries it.
func (f *CursorFlusher) Flush(ctx context.Context) error {
	f.mu.Lock()
	batch := f.pending
	f.pending = map[cursorKey]chat.ReceiptState{}
	f.mu.Unlock()
	if len(batch) == 0 {
		return nil
	}
	cs := make([]chat.ReceiptState, 0, len(batch))
	for _, c := range batch {
		cs = append(cs, c)
	}
	if err := f.st.SaveCursors(ctx, cs); err != nil {
		f.mu.Lock()
		for _, c := range cs {
			f.merge(c)
		}
		f.mu.Unlock()
		return err
	}
	return nil
}

// Run flushes every tick until ctx ends, then flushes once more so a graceful shutdown loses
// nothing marked after the last tick.
func (f *CursorFlusher) Run(ctx context.Context) {
	t := time.NewTicker(f.every)
	defer t.Stop()
	for {
		select {
		case <-t.C:
			if err := f.Flush(ctx); err != nil {
				slog.Warn("cursors: flush failed; retrying next tick", "err", err)
			}
		case <-ctx.Done():
			final, cancel := context.WithTimeout(context.Background(), cursorFinalFlushTimeout)
			defer cancel()
			if err := f.Flush(final); err != nil {
				slog.Warn("cursors: final flush failed; Redis still holds these cursors", "err", err)
			}
			return
		}
	}
}
