package stats

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"

	"github.com/huydang/backend/internal/bus"
	"github.com/twmb/franz-go/pkg/kgo"
)

// errRestore marks a failed restore. Run stops on it rather than count from empty state: the
// first new record would write a low count into the compacted conv.stats, and every later
// restore would trust that copy because it has the higher last_seq.
var errRestore = errors.New("stats: restore failed")

// Run is the `zalo stats` loop. Each poll becomes one Kafka transaction holding the new
// conv.stats records AND the input offsets (GroupTransactSession, D24): either both happen or
// neither. On assignment it first reads its conv.stats partitions to the end (D25); that works
// because conv.stats uses the same 16 partitions and key as msg.committed (D5). onCommit gets
// the Stats each committed batch changed. instance makes the transactional id unique per
// process, so a second `zalo stats` shares the work instead of fencing the first.
//
// A failed restore cancels Run's context with the error as its cause. Cancelling (not just
// storing the error) matters: it also wakes a PollFetches that would otherwise block forever
// when no new record arrives.
func Run(ctx context.Context, brokers []string, t bus.Topics, instance string, onCommit func([]Stat)) error {
	ctx, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	c := NewCounter()
	sess, err := kgo.NewGroupTransactSession(sessionOptions(brokers, t, instance, c, stop)...)
	if err != nil {
		return err
	}
	defer sess.Close()
	for ctx.Err() == nil {
		if err := countOnce(ctx, sess, c, t, onCommit); err != nil {
			return err
		}
	}
	if cause := context.Cause(ctx); errors.Is(cause, errRestore) {
		return cause
	}
	return nil
}

// sessionOptions configures the transactional consumer: read_committed input, stable offset
// fetches (KIP-447), and the rebalance callbacks that restore or forget per-partition state.
// stop is called with the error when a restore fails.
func sessionOptions(brokers []string, t bus.Topics, instance string, c *Counter, stop context.CancelCauseFunc) []kgo.Opt {
	return []kgo.Opt{
		kgo.SeedBrokers(brokers...),
		kgo.TransactionalID(t.Name("zalo-stats-" + instance)),
		kgo.ConsumerGroup(t.Name(bus.GroupStats)),
		kgo.ConsumeTopics(t.Committed()),
		kgo.FetchIsolationLevel(kgo.ReadCommitted()),
		kgo.RequireStableFetchOffsets(),
		kgo.ConsumeResetOffset(kgo.NewOffset().AtStart()),
		kgo.RecordPartitioner(kgo.ManualPartitioner()),
		kgo.OnPartitionsAssigned(func(ctx context.Context, _ *kgo.Client, a map[string][]int32) {
			if err := restore(ctx, brokers, t, c, a[t.Committed()]); err != nil {
				stop(err)
			}
		}),
		kgo.OnPartitionsRevoked(func(_ context.Context, _ *kgo.Client, r map[string][]int32) { forget(c, r[t.Committed()]) }),
		kgo.OnPartitionsLost(func(_ context.Context, _ *kgo.Client, l map[string][]int32) { forget(c, l[t.Committed()]) }),
	}
}

// countOnce polls once and counts the records in one transaction.
func countOnce(ctx context.Context, sess *kgo.GroupTransactSession, c *Counter, t bus.Topics, onCommit func([]Stat)) error {
	fetches := sess.PollFetches(ctx)
	if ctx.Err() != nil {
		return nil
	}
	if err := sess.Begin(); err != nil {
		return fmt.Errorf("begin: %w", err)
	}
	commit := kgo.TryCommit
	if out := statRecords(c, t, fetches); len(out) > 0 {
		if err := sess.ProduceSync(ctx, out...).FirstErr(); err != nil {
			slog.Warn("stats: produce failed, aborting this batch", "err", err)
			commit = kgo.TryAbort
		}
	}
	committed, err := sess.End(ctx, commit)
	if !committed {
		c.Discard() // the records will be fetched again
		// franz-go: no End error is retryable (failed transactional state, or fenced), so looping
		// would only spin. An error while shutting down is just the cancelled context.
		if err != nil && ctx.Err() == nil {
			return fmt.Errorf("end transaction: %w", err)
		}
		return nil
	}
	if changed := c.Commit(); len(changed) > 0 && onCommit != nil {
		onCommit(changed)
	}
	return nil
}

// statRecords counts every fetched record and returns one conv.stats record per change, in the
// same partition as its input. Unreadable records are skipped: the counter doesn't own the DLQ.
func statRecords(c *Counter, t bus.Topics, fetches kgo.Fetches) []*kgo.Record {
	var out []*kgo.Record
	fetches.EachRecord(func(r *kgo.Record) {
		m, err := bus.Decode(r)
		if err != nil {
			slog.Warn("stats: skipping a record it can't read", "partition", r.Partition, "offset", r.Offset, "err", err)
			return
		}
		if s, changed := c.Apply(m); changed {
			value, _ := json.Marshal(s)
			out = append(out, &kgo.Record{Topic: t.Stats(), Partition: r.Partition, Key: bus.Key(s.ConvID), Value: value})
		}
	})
	return out
}

// forget drops the state of revoked or lost partitions.
func forget(c *Counter, parts []int32) {
	for _, p := range parts {
		c.Forget(int(p))
	}
}
