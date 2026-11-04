// Package stats is `zalo stats` (ZL-M5, D23-D25): a consumer that keeps the latest
// {messages, recalls, last_seq} per conversation in the compacted topic conv.stats. It is the
// one place where exactly-once is real: its input, its output and its offsets are all in Kafka,
// so one transaction covers them.
package stats

import (
	"sync"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/sequencer"
)

// Stat is one conversation's counts, the value stored in conv.stats under key conv_id.
type Stat struct {
	ConvID    int64 `json:"conv_id"`
	Messages  int64 `json:"messages"`
	Recalls   int64 `json:"recalls"`
	LastSeq   int64 `json:"last_seq"`
	UpdatedAt int64 `json:"updated_at"` // unix ms of the last counted message
}

// Counter holds committed Stats plus the changes of the batch in progress. The batch is kept
// apart so an aborted Kafka transaction can be undone (Discard): otherwise its records, fetched
// again, would be skipped as "already counted".
type Counter struct {
	mu        sync.Mutex
	committed map[int64]Stat
	pending   map[int64]Stat
}

// NewCounter returns an empty counter.
func NewCounter() *Counter {
	return &Counter{committed: map[int64]Stat{}, pending: map[int64]Stat{}}
}

// Apply counts m into the batch and returns the new Stat. changed=false means m.Seq <= last_seq:
// a relay republish the Kafka transaction couldn't prevent (D14, D23).
func (c *Counter) Apply(m proto.Message) (Stat, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	s := c.current(m.ConvID)
	if m.Seq <= s.LastSeq {
		return s, false
	}
	if m.Kind == proto.KindRecall {
		s.Recalls++
	} else {
		s.Messages++
	}
	s.LastSeq, s.UpdatedAt = m.Seq, m.TS
	c.pending[m.ConvID] = s
	return s, true
}

// current is conv's Stat as the batch sees it (call with mu held).
func (c *Counter) current(conv int64) Stat {
	if s, ok := c.pending[conv]; ok {
		return s
	}
	if s, ok := c.committed[conv]; ok {
		return s
	}
	return Stat{ConvID: conv}
}

// Commit keeps the batch (its transaction committed) and returns what changed.
func (c *Counter) Commit() []Stat {
	c.mu.Lock()
	defer c.mu.Unlock()
	changed := make([]Stat, 0, len(c.pending))
	for conv, s := range c.pending {
		c.committed[conv] = s
		changed = append(changed, s)
	}
	c.pending = map[int64]Stat{}
	return changed
}

// Discard drops the batch (its transaction aborted).
func (c *Counter) Discard() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.pending = map[int64]Stat{}
}

// Restore loads a Stat read back from conv.stats, keeping whichever copy is further along.
func (c *Counter) Restore(s Stat) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if old, ok := c.committed[s.ConvID]; !ok || s.LastSeq > old.LastSeq {
		c.committed[s.ConvID] = s
	}
}

// Forget drops every conversation of a partition this process no longer owns, so a later
// re-assignment restores fresh state instead of trusting an old copy.
func (c *Counter) Forget(partition int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for conv := range c.committed {
		if sequencer.PartitionOf(conv) == partition {
			delete(c.committed, conv)
		}
	}
}

// Get returns conv's committed Stat.
func (c *Counter) Get(conv int64) (Stat, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	s, ok := c.committed[conv]
	return s, ok
}
