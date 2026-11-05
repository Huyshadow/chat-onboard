// Package sequencer is the Conversation Sequencer (artifact §2 node "Conversation
// Sequencer", §2b.6): the ONE place allowed to hand out seq numbers for a conversation.
//
// Why one owner? seq must increase by exactly 1 per message per conversation, on every
// device, with no gaps and no duplicates. If any stateless Router could assign seq, two
// routers would read "last = 41" at the same time and both write 42. You can fix that with a
// distributed lock per message (slow), or by making one process the owner of each
// conversation so it can count in memory (fast). Ownership is per partition
// (conv_id % 16) so it can move between cores (lease.go), and Postgres fencing (store.Append)
// stops an ex-owner that hasn't noticed it lost the lease.
package sequencer

import (
	"context"
	"sync"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/store"
)

// Partitions is the number of ownership units. Artifact §2b.6 uses 4096 so adding a node
// moves a small slice; 16 keeps the demo's `redis-cli KEYS seq:owner:*` readable.
const Partitions = 16

// PartitionOf maps a conversation to its partition. Every core computes the same answer, so
// any Router can find the owner without asking anyone.
func PartitionOf(convID int64) int {
	return conversation.PartitionOf(convID)
}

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
	store *store.Store
	mu    sync.Mutex
	convs map[int64]*convState
}

// New builds a Sequencer. It does not know about leases: the Router passes the epoch of the
// lease it holds, which keeps this type testable without Redis.
func New(st *store.Store) *Sequencer {
	return &Sequencer{store: st, convs: map[int64]*convState{}}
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

// Append assigns the next seq and persists the message, returning (message, duplicate, err).
// The caller fills nm with the authorized SEND; Append sets the three fields that are the
// Sequencer's to decide: Seq, and Epoch and Partition, its proof of ownership for fencing. (Until
// ZL-M6 a separate Input type repeated every other field of NewMessage, copied field by field.)
//
// The counter is loaded lazily from the Log (MaxSeq) the first time this core sees the conv,
// which is how a new owner continues where the old one stopped. On ANY error the counter is
// marked unloaded, because we no longer know if the failed write committed; re-reading the
// Log is the only safe answer. A duplicate does not advance the counter: no new row exists.
func (s *Sequencer) Append(ctx context.Context, epoch int64, nm store.NewMessage) (proto.Message, bool, error) {
	c := s.conv(nm.ConvID)
	c.mu.Lock()
	defer c.mu.Unlock()

	if !c.loaded {
		last, err := s.store.MaxSeq(ctx, nm.ConvID)
		if err != nil {
			return proto.Message{}, false, err
		}
		c.last, c.loaded = last, true
	}
	nm.Seq, nm.Epoch, nm.Partition = c.last+1, epoch, PartitionOf(nm.ConvID)
	msg, dup, err := s.store.Append(ctx, nm)
	if err != nil {
		c.loaded = false
		return proto.Message{}, false, err
	}
	if !dup {
		c.last = msg.Seq
	}
	c.used = time.Now()
	return msg, dup, nil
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
		if PartitionOf(id) == p {
			delete(s.convs, id)
		}
	}
}
