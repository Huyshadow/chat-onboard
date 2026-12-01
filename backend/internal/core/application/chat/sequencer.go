package chat

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
)

// convState is the in-memory counter for one conversation. Its mutex serializes
// "pick next seq + commit" so two concurrent sends in one conv can't both pick 42.
// Different conversations have different mutexes, so they never wait on each other.
type convState struct {
	mu     sync.Mutex
	last   int64
	loaded bool
	used   time.Time // last Append, for EvictIdle (ZL-M6)
}

// Sequencer holds counters for the conversations this core has touched.
type Sequencer struct {
	appender MessageAppender
	mu       sync.Mutex
	convs    map[int64]*convState
}

// NewSequencer builds a Sequencer. It does not know about leases: the Router passes the epoch of the
// lease it holds, which keeps this type testable without Redis.
func NewSequencer(a MessageAppender) *Sequencer {
	return &Sequencer{appender: a, convs: map[int64]*convState{}}
}

// conv returns the counter for convID, creating it on first use. The map lock is held only
// for the lookup, never during database I/O.
func (s *Sequencer) conv(convID int64) *convState {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.convs[convID]
	if !ok {
		c = &convState{used: time.Now()} // never "idle since 1970": EvictIdle must not take a counter being created
		s.convs[convID] = c
	}
	return c
}

// AppendBatch assigns the next server_ids and persists a batch of one conversation, returning one
// BatchItem per message (spec §6.1). The caller fills the messages with the authorized SEND_BATCH;
// AppendBatch sets the fields that are the Sequencer's to decide: ServerID (the batch's items get
// last+1, last+2, … in order; the store numbers only the ones it writes, contiguously from the
// first, so dups and rejected items leave no hole), and Epoch and Partition, its proof of
// ownership for fencing. All of it happens under the conversation's mutex, so no other write can
// take a server_id inside the batch's range.
//
// The counter is loaded lazily from the Log (MaxSeq) the first time this core sees the conv,
// which is how a new owner continues where the old one stopped. On ANY error the counter is
// marked unloaded, because we no longer know if the failed write committed; re-reading the
// Log is the only safe answer. Dups and rejected items do not advance the counter: no new row exists.
func (s *Sequencer) AppendBatch(ctx context.Context, epoch int64, ms []chat.NewMessage) ([]chat.BatchItem, error) {
	if len(ms) == 0 {
		return nil, nil
	}
	conv := ms[0].ConvID
	c := s.conv(conv)
	c.mu.Lock()
	defer c.mu.Unlock()

	if !c.loaded {
		last, err := s.appender.MaxSeq(ctx, conv)
		if err != nil {
			return nil, err
		}
		c.last, c.loaded = last, true
	}
	ms = slices.Clone(ms)
	for i := range ms {
		ms[i].ServerID, ms[i].Epoch, ms[i].Partition = c.last+1+int64(i), epoch, conversation.PartitionOf(conv)
	}
	items, err := s.appender.AppendBatch(ctx, ms)
	if err != nil {
		c.loaded = false
		return nil, err
	}
	for _, it := range items {
		if it.Status == chat.ItemOK && it.Msg.ServerID > c.last {
			c.last = it.Msg.ServerID
		}
	}
	c.used = time.Now()
	return items, nil
}

// Append is AppendBatch of one message, answered the pre-batch way: (message, duplicate, err),
// with a rejected item as chat.ErrIDReused or chat.ErrNotAllowed.
func (s *Sequencer) Append(ctx context.Context, epoch int64, nm chat.NewMessage) (chat.Message, bool, error) {
	items, err := s.AppendBatch(ctx, epoch, []chat.NewMessage{nm})
	if err != nil {
		return chat.Message{}, false, err
	}
	switch it := items[0]; it.Status {
	case chat.ItemDup:
		return it.Msg, true, nil
	case chat.ItemRejected:
		if it.Code == chat.RejectIDReused {
			return chat.Message{}, false, chat.ErrIDReused
		}
		return chat.Message{}, false, chat.ErrNotAllowed
	default:
		return it.Msg, false, nil
	}
}

// EvictIdle drops the counters of conversations nobody wrote to for idle, and returns how many
// (ZL-M6, audit P4). Without it the map grew by one entry per conversation ever written and was
// only trimmed when a partition was lost. A counter is just a cached MaxSeq, so evicting one
// costs a single query the next time that conversation speaks. A counter whose lock is held (a
// write in progress) is skipped, and an evicted one is marked unloaded first, so a request that
// already holds it reloads from the Log instead of trusting it.
func (s *Sequencer) EvictIdle(idle time.Duration) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for id, c := range s.convs {
		if !c.mu.TryLock() {
			continue
		}
		if time.Since(c.used) > idle {
			c.loaded = false
			delete(s.convs, id)
			n++
		}
		c.mu.Unlock()
	}
	return n
}

// RunEviction calls EvictIdle(idle) every idle/2 until ctx ends.
func (s *Sequencer) RunEviction(ctx context.Context, idle time.Duration) {
	t := time.NewTicker(idle / 2)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.EvictIdle(idle)
		}
	}
}

// Forget drops the counters of every conversation in partition p. Leases calls it when this
// core loses p: while we didn't own it, someone else may have written, so our cached "last"
// is stale. If we regain p later, the counters reload from the Log.
//
// A request already holding an old convState keeps using it; if it races with a fresh one,
// the (conv_id, seq) primary key rejects the loser and the client retries. Fencing and the
// primary key are the real guarantees; the cache is only a speed-up.
func (s *Sequencer) Forget(p int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id := range s.convs {
		if conversation.PartitionOf(id) == p {
			delete(s.convs, id)
		}
	}
}
