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
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/huydang/backend/internal/store"
)

// Partitions is the number of ownership units. Artifact §2b.6 uses 4096 so adding a node
// moves a small slice; 16 keeps the demo's `redis-cli KEYS seq:owner:*` readable.
const Partitions = conversation.Partitions

// PartitionOf maps a conversation to its partition. Every core computes the same answer, so
// any Router can find the owner without asking anyone.
func PartitionOf(convID int64) int {
	return conversation.PartitionOf(convID)
}

// Sequencer is the legacy entry point of the Conversation Sequencer. The counters, the idle
// eviction and Forget live in core/application/chat; this wrapper maps the legacy store and wire
// types onto the domain ones until the router moves (R3a).
type Sequencer struct {
	core *appchat.Sequencer
}

// New builds a Sequencer over st's Conversation Log. It does not know about leases: the Router
// passes the epoch of the lease it holds, which keeps this type testable without Redis.
func New(st *store.Store) *Sequencer {
	return &Sequencer{core: appchat.NewSequencer(st.Messages())}
}

// Append assigns the next seq and persists the message, returning (message, duplicate, err).
func (s *Sequencer) Append(ctx context.Context, epoch int64, nm store.NewMessage) (proto.Message, bool, error) {
	msg, dup, err := s.core.Append(ctx, epoch, nm.ToDomain())
	if err != nil {
		return proto.Message{}, false, err
	}
	return httpchat.MessageToContract(msg), dup, nil
}

// EvictIdle drops the counters of conversations nobody wrote to for idle, and returns how many.
func (s *Sequencer) EvictIdle(idle time.Duration) int { return s.core.EvictIdle(idle) }

// RunEviction calls EvictIdle(idle) every idle/2 until ctx ends.
func (s *Sequencer) RunEviction(ctx context.Context, idle time.Duration) {
	s.core.RunEviction(ctx, idle)
}

// Forget drops the counters of every conversation in partition p.
func (s *Sequencer) Forget(p int) { s.core.Forget(p) }

// Core exposes the application Sequencer so the SEND use case can append through it directly.
// It is a bridge: R4 removes this package, and the use case then receives the Sequencer itself.
func (s *Sequencer) Core() *appchat.Sequencer { return s.core }
