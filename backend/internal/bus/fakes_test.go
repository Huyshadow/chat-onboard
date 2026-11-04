package bus

import (
	"cmp"
	"context"
	"slices"
	"sync"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/sequencer"
	"github.com/huydang/backend/internal/store"
	"github.com/twmb/franz-go/pkg/kgo"
)

// fakeOutbox is an in-memory outbox with the same ordering rule as the real query.
type fakeOutbox struct {
	mu     sync.Mutex
	rows   []proto.Message
	nReads int
}

// add puts rows into the outbox.
func (f *fakeOutbox) add(msgs ...proto.Message) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rows = append(f.rows, msgs...)
}

// left returns how many rows are still waiting.
func (f *fakeOutbox) left() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.rows)
}

// reads returns how many times the outbox was polled.
func (f *fakeOutbox) reads() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.nReads
}

// OutboxPartition returns partition p's rows sorted by (conv, seq), up to limit.
func (f *fakeOutbox) OutboxPartition(_ context.Context, p, limit int) ([]proto.Message, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.nReads++
	var out []proto.Message
	for _, m := range f.rows {
		if sequencer.PartitionOf(m.ConvID) == p {
			out = append(out, m)
		}
	}
	slices.SortFunc(out, func(a, b proto.Message) int {
		return cmp.Or(cmp.Compare(a.ConvID, b.ConvID), cmp.Compare(a.Seq, b.Seq))
	})
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

// DeleteOutbox removes the given rows. Like the real query, it fails on a cancelled ctx.
func (f *fakeOutbox) DeleteOutbox(ctx context.Context, keys []store.OutboxKey) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rows = slices.DeleteFunc(f.rows, func(m proto.Message) bool {
		return slices.Contains(keys, store.OutboxKey{ConvID: m.ConvID, Seq: m.Seq})
	})
	return nil
}

// fakeProducer records each published batch. fail is a queue of errors returned by the next
// Publish calls (nil entries succeed); failAlways makes every call fail.
type fakeProducer struct {
	mu         sync.Mutex
	fail       []error
	failAlways error
	batches    [][]proto.Message
	closed     bool
}

// Publish records the batch or returns the next queued error.
func (f *fakeProducer) Publish(_ context.Context, msgs []proto.Message) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failAlways != nil {
		return f.failAlways
	}
	if len(f.fail) > 0 {
		err := f.fail[0]
		f.fail = f.fail[1:]
		if err != nil {
			return err
		}
	}
	f.batches = append(f.batches, slices.Clone(msgs))
	return nil
}

// Close marks the producer closed.
func (f *fakeProducer) Close() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.closed = true
}

// published returns a copy of every batch so far.
func (f *fakeProducer) published() [][]proto.Message {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.batches)
}

// isClosed reports whether Close was called.
func (f *fakeProducer) isClosed() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.closed
}

// fakeFan records deliveries per conversation. fail is a queue of errors for the next calls.
type fakeFan struct {
	mu   sync.Mutex
	fail []error
	got  map[int64][]int64
}

// Deliver records m or returns the next queued error.
func (f *fakeFan) Deliver(_ context.Context, m proto.Message) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.fail) > 0 {
		err := f.fail[0]
		f.fail = f.fail[1:]
		if err != nil {
			return err
		}
	}
	if f.got == nil {
		f.got = map[int64][]int64{}
	}
	f.got[m.ConvID] = append(f.got[m.ConvID], m.Seq)
	return nil
}

// seqs returns the seqs delivered for conv, in delivery order.
func (f *fakeFan) seqs(conv int64) []int64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.got[conv])
}

// fakeMembers maps conversations to members. fail is a queue of errors for the next calls.
type fakeMembers struct {
	mu     sync.Mutex
	byConv map[int64][]string
	fail   []error
}

// Members returns conv's members or the next queued error.
func (f *fakeMembers) Members(_ context.Context, conv int64) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.fail) > 0 {
		err := f.fail[0]
		f.fail = f.fail[1:]
		if err != nil {
			return nil, err
		}
	}
	return f.byConv[conv], nil
}

// set gives conv these members.
func (f *fakeMembers) set(conv int64, users ...string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.byConv == nil {
		f.byConv = map[int64][]string{}
	}
	f.byConv[conv] = users
}

// fakeDLQ records the reason of every parked record.
type fakeDLQ struct {
	mu      sync.Mutex
	reasons []string
}

// Send records the reason.
func (f *fakeDLQ) Send(_ context.Context, _ *kgo.Record, reason string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reasons = append(f.reasons, reason)
	return nil
}
