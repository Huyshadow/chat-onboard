package bus

import (
	"context"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/sequencer"
	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kgo"
)

// Replay reads conv's records from msg.committed and calls fn for each, oldest first (D26).
// It joins no group: it assigns the one partition conv lives in, seeks by time (since > 0) or
// from the oldest record Kafka still keeps, and stops at the current end. The consumer groups
// never notice it. Past retention (7 days) records are gone: Kafka is a replayable log, not
// the system of record (D27). Returns how many records matched.
func Replay(ctx context.Context, brokers []string, adm *kadm.Client, t Topics, conv int64, since time.Duration,
	fn func(*kgo.Record, proto.Message)) (int, error) {
	p := int32(sequencer.PartitionOf(conv))
	from, to, err := Bounds(ctx, adm, t.Committed())
	if err != nil {
		return 0, err
	}
	start := from[p]
	if since > 0 {
		if start, err = offsetAfter(ctx, adm, t.Committed(), p, time.Now().Add(-since), to[p]); err != nil {
			return 0, err
		}
	}
	matched := 0
	err = ReadTo(ctx, brokers, t.Committed(), map[int32]int64{p: start}, map[int32]int64{p: to[p]}, func(r *kgo.Record) {
		if key, err := ConvOf(r.Key); err != nil || key != conv {
			return
		}
		m, err := Decode(r)
		if err != nil {
			return
		}
		matched++
		fn(r, m)
	})
	return matched, err
}

// offsetAfter is the first offset of partition p written at or after `at`, or end if none is.
func offsetAfter(ctx context.Context, adm *kadm.Client, topic string, p int32, at time.Time, end int64) (int64, error) {
	listed, err := adm.ListOffsetsAfterMilli(ctx, at.UnixMilli(), topic)
	if err != nil {
		return 0, err
	}
	o, ok := listed.Lookup(topic, p)
	if !ok || o.Err != nil || o.Offset < 0 {
		return end, nil
	}
	return o.Offset, nil
}
