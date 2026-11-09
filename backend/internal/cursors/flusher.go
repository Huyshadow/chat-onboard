// Package cursors writes receipt cursors to Postgres in batches (ZL-M9 RC-15).
//
// Redis stays the live store for receipts (internal/inbox): fast, and a max-merge there needs no
// owner. But Redis forgets on a flush or a failover, so the cursors are also kept in
// conv_members. Writing one row per DELIVERED/READ would put a Postgres UPDATE on the hottest
// path (one message in a 200-member group brings ~320 of them), so the router only Marks a
// cursor here and a ticker writes the latest value of each, one statement per tick.
package cursors

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/huydang/backend/internal/store"
)

// saver is the one store method the flusher needs; tests count calls through a fake.
type saver interface {
	SaveCursors(ctx context.Context, cs []store.Cursor) error
}

type key struct {
	conv int64
	user string
}

// finalFlushTimeout bounds the flush at shutdown. It runs on a detached context because the one
// Run was given is already cancelled by then.
const finalFlushTimeout = 5 * time.Second

// Flusher coalesces cursor moves and saves them every tick. Safe for concurrent use.
type Flusher struct {
	st    saver
	every time.Duration

	mu      sync.Mutex
	pending map[key]store.Cursor
}

// New returns a Flusher that saves to st every `every` once Run is started.
func New(st *store.Store, every time.Duration) *Flusher { return newWith(st, every) }

func newWith(st saver, every time.Duration) *Flusher {
	return &Flusher{st: st, every: every, pending: map[key]store.Cursor{}}
}

// Mark records that a cursor moved. Both cursors only go forward, so Mark keeps the larger of
// each field: 100 marks for one member between ticks become one row write.
func (f *Flusher) Mark(c store.Cursor) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.merge(c)
}

// merge max-merges c into pending; the caller holds f.mu.
func (f *Flusher) merge(c store.Cursor) {
	k := key{c.ConvID, c.User}
	cur := f.pending[k]
	cur.ConvID, cur.User = c.ConvID, c.User
	cur.Delivered = max(cur.Delivered, c.Delivered)
	cur.Read = max(cur.Read, c.Read)
	f.pending[k] = cur
}

// Flush saves everything marked since the last flush in one SaveCursors call. On an error the
// batch is merged back (with anything marked meanwhile), so the next tick retries it.
func (f *Flusher) Flush(ctx context.Context) error {
	f.mu.Lock()
	batch := f.pending
	f.pending = map[key]store.Cursor{}
	f.mu.Unlock()
	if len(batch) == 0 {
		return nil
	}
	cs := make([]store.Cursor, 0, len(batch))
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
func (f *Flusher) Run(ctx context.Context) {
	t := time.NewTicker(f.every)
	defer t.Stop()
	for {
		select {
		case <-t.C:
			if err := f.Flush(ctx); err != nil {
				slog.Warn("cursors: flush failed; retrying next tick", "err", err)
			}
		case <-ctx.Done():
			final, cancel := context.WithTimeout(context.Background(), finalFlushTimeout)
			defer cancel()
			if err := f.Flush(final); err != nil {
				slog.Warn("cursors: final flush failed; Redis still holds these cursors", "err", err)
			}
			return
		}
	}
}
