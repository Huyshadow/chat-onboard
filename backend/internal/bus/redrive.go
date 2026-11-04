package bus

import (
	"context"
	"log/slog"
	"time"

	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kgo"
)

// redriveIdle ends a redrive when the DLQ has nothing more for our group.
const redriveIdle = 5 * time.Second

// Redrive moves every record now in the DLQ back onto msg.committed, once: the redrive group
// commits each record after re-producing it. Use it after fixing the cause (drill 7: give the
// conversation a member). Records parked again during this run land after `end` and wait for
// the next redrive. Returns how many were moved.
func Redrive(ctx context.Context, brokers []string, t Topics) (int, error) {
	end, err := dlqEnd(ctx, brokers, t)
	if err != nil || end == 0 {
		return 0, err
	}
	cl, err := kgo.NewClient(kgo.SeedBrokers(brokers...),
		kgo.ConsumerGroup(t.Name(GroupRedrive)),
		kgo.ConsumeTopics(t.DLQ()),
		kgo.ConsumeResetOffset(kgo.NewOffset().AtStart()),
		kgo.DisableAutoCommit(),
		kgo.RecordPartitioner(kgo.ManualPartitioner()))
	if err != nil {
		return 0, err
	}
	defer cl.Close()
	return redriveUntil(ctx, cl, t, end)
}

// dlqEnd returns the DLQ's end offset (it has one partition).
func dlqEnd(ctx context.Context, brokers []string, t Topics) (int64, error) {
	cl, err := kgo.NewClient(kgo.SeedBrokers(brokers...))
	if err != nil {
		return 0, err
	}
	defer cl.Close()
	_, to, err := Bounds(ctx, kadm.NewClient(cl), t.DLQ())
	return to[0], err
}

// redriveUntil re-produces DLQ records with offsets below end, committing each after its
// copy is safely in msg.committed. It stops at end, or when nothing arrives for redriveIdle.
func redriveUntil(ctx context.Context, cl *kgo.Client, t Topics, end int64) (int, error) {
	moved := 0
	for {
		pctx, cancel := context.WithTimeout(ctx, redriveIdle)
		recs := cl.PollFetches(pctx).Records()
		cancel()
		if ctx.Err() != nil || len(recs) == 0 {
			return moved, ctx.Err()
		}
		for _, r := range recs {
			if r.Offset >= end {
				return moved, nil
			}
			if err := redriveOne(ctx, cl, t, r); err != nil {
				return moved, err
			}
			moved++
		}
	}
}

// redriveOne re-produces one DLQ record and commits it. A record with an unreadable key can't
// be routed anywhere; it is committed and skipped with a log line.
func redriveOne(ctx context.Context, cl *kgo.Client, t Topics, r *kgo.Record) error {
	back, err := Redriven(t, r)
	if err != nil {
		slog.Warn("redrive: skipping a DLQ record with no usable key", "offset", r.Offset, "err", err)
		return cl.CommitRecords(ctx, r)
	}
	if err := cl.ProduceSync(ctx, back).FirstErr(); err != nil {
		return err
	}
	return cl.CommitRecords(ctx, r)
}
