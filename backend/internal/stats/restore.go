package stats

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/huydang/backend/internal/bus"
	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kgo"
)

// stableWait bounds how long restore waits for an open transaction on conv.stats to end. It is
// longer than franz-go's default 40s transaction timeout, after which the broker aborts the
// transaction of a producer that died, so a crashed previous owner can't make restore fail.
// stablePollGap is the pause between two checks.
const (
	stableWait    = 60 * time.Second
	stablePollGap = 200 * time.Millisecond
)

// restore reads the given conv.stats partitions to their end into c. It runs inside
// OnPartitionsAssigned, so no record of those partitions is counted before it ends. Any error
// is wrapped in errRestore so Run stops.
func restore(ctx context.Context, brokers []string, t bus.Topics, c *Counter, parts []int32) error {
	if len(parts) == 0 {
		return nil
	}
	if err := load(ctx, brokers, t, c, parts); err != nil {
		return fmt.Errorf("%w: partitions %v: %w", errRestore, parts, err)
	}
	return nil
}

// load does restore's work: find where each partition really ends, then read up to there.
func load(ctx context.Context, brokers []string, t bus.Topics, c *Counter, parts []int32) error {
	cl, err := kgo.NewClient(kgo.SeedBrokers(brokers...))
	if err != nil {
		return err
	}
	defer cl.Close()
	from, to, err := stableBounds(ctx, kadm.NewClient(cl), t.Stats(), parts)
	if err != nil {
		return err
	}
	return bus.ReadTo(ctx, brokers, t.Stats(), from, to, func(r *kgo.Record) {
		var s Stat
		if json.Unmarshal(r.Value, &s) == nil {
			c.Restore(s)
		}
	})
}

// stableBounds returns where to start and stop reading each of parts. It first takes the high
// watermark, then waits until the last stable offset (LSO) reaches it.
//
// Why wait: franz-go calls OnPartitionsAssigned BEFORE it fetches the group's offsets, and
// RequireStableFetchOffsets makes that fetch wait for any open transaction. If the previous
// owner's last transaction is still open (or its markers aren't written yet), the LSO sits below
// that transaction's conv.stats records. Reading only to the LSO would miss them, while the
// offset fetch would later return that transaction's input offsets, so those messages would
// never be counted. The previous owner's records are already written by now: its session holds
// the revoke callback until End returns, so the high watermark taken here covers them.
func stableBounds(ctx context.Context, adm *kadm.Client, topic string, parts []int32) (from, to map[int32]int64, err error) {
	high, err := highWatermarks(ctx, adm, topic)
	if err != nil {
		return nil, nil, err
	}
	deadline := time.Now().Add(stableWait)
	for {
		start, stable, err := bus.Bounds(ctx, adm, topic)
		if err != nil {
			return nil, nil, err
		}
		if reached(stable, high, parts) {
			return only(start, parts), only(high, parts), nil
		}
		if time.Now().After(deadline) {
			return nil, nil, fmt.Errorf("%s partitions %v: a transaction stayed open longer than %s", topic, parts, stableWait)
		}
		if err := pause(ctx, stablePollGap); err != nil {
			return nil, nil, err
		}
	}
}

// highWatermarks returns each partition's high watermark: the offset after the last record
// written, committed or not. bus.Bounds only gives the last stable offset, so this asks for the
// high watermark itself, and checks per-partition errors the same way Bounds does: without the
// check a missing conv.stats would look like an empty one.
func highWatermarks(ctx context.Context, adm *kadm.Client, topic string) (map[int32]int64, error) {
	ends, err := adm.ListEndOffsets(ctx, topic)
	if err != nil {
		return nil, err
	}
	if err := ends.Error(); err != nil {
		return nil, fmt.Errorf("topic %s: %w", topic, err)
	}
	high := map[int32]int64{}
	ends.Each(func(o kadm.ListedOffset) { high[o.Partition] = o.Offset })
	return high, nil
}

// reached reports whether every partition's last stable offset has caught up to its high
// watermark, meaning no transaction below it is still open.
func reached(stable, high map[int32]int64, parts []int32) bool {
	for _, p := range parts {
		if stable[p] < high[p] {
			return false
		}
	}
	return true
}

// only keeps the offsets of parts.
func only(offsets map[int32]int64, parts []int32) map[int32]int64 {
	kept := map[int32]int64{}
	for _, p := range parts {
		kept[p] = offsets[p]
	}
	return kept
}

// pause sleeps for d, or returns early with ctx's error if ctx ends first.
func pause(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
