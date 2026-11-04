// Package stats runs the Kafka consume-transform-produce transaction and restore.
// Pure counting transitions live in domain/stats; this legacy boundary retains
// the existing contract message inputs and conv.stats JSON representation.
package stats

import (
	"github.com/huydang/backend/internal/adapter/kafka"
	"github.com/huydang/backend/internal/contract/proto"
	domainstats "github.com/huydang/backend/internal/domain/stats"
)

// Stat is one conversation's counts, the value stored in conv.stats under key conv_id.
type Stat struct {
	ConvID    int64 `json:"conv_id"`
	Messages  int64 `json:"messages"`
	Recalls   int64 `json:"recalls"`
	LastSeq   int64 `json:"last_seq"`
	UpdatedAt int64 `json:"updated_at"` // unix ms of the last counted message
}

// Counter adapts legacy wire records to the shared domain counter.
type Counter struct{ counter *domainstats.Counter }

func NewCounter() *Counter { return &Counter{counter: domainstats.NewCounter()} }

func (c *Counter) Apply(m proto.Message) (Stat, bool) {
	s, changed := c.counter.Apply(kafka.MessageToDomain(m))
	return Stat(s), changed
}

func (c *Counter) Commit() []Stat {
	changes := c.counter.Commit()
	out := make([]Stat, 0, len(changes))
	for _, s := range changes {
		out = append(out, Stat(s))
	}
	return out
}

func (c *Counter) Discard()             { c.counter.Discard() }
func (c *Counter) Restore(s Stat)       { c.counter.Restore(domainstats.Stat(s)) }
func (c *Counter) Forget(partition int) { c.counter.Forget(partition) }
func (c *Counter) Get(conv int64) (Stat, bool) {
	s, ok := c.counter.Get(conv)
	return Stat(s), ok
}
