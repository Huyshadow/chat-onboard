package bus

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kgo"
)

// fetchMaxWait keeps every fetch short so the quiet check runs often; caughtUpWindow is how long
// with no records at all makes ReadTo give up with a NotCaughtUpError. It is longer than a few
// fetches so a brief broker stall doesn't fail a read.
const (
	fetchMaxWait   = 500 * time.Millisecond
	caughtUpWindow = 2 * time.Second
)

// Bounds returns, per partition of topic, the first offset still kept (from) and the last
// stable offset (to): everything before `to` is committed or aborted, nothing is still open.
// A per-partition error (a missing topic is one) is returned, never read as an empty topic.
func Bounds(ctx context.Context, adm *kadm.Client, topic string) (from, to map[int32]int64, err error) {
	starts, err := adm.ListStartOffsets(ctx, topic)
	if err != nil {
		return nil, nil, err
	}
	ends, err := adm.ListCommittedOffsets(ctx, topic)
	if err != nil {
		return nil, nil, err
	}
	if err := starts.Error(); err != nil {
		return nil, nil, fmt.Errorf("start offsets of %s: %w", topic, err)
	}
	if err := ends.Error(); err != nil {
		return nil, nil, fmt.Errorf("end offsets of %s: %w", topic, err)
	}
	from, to = map[int32]int64{}, map[int32]int64{}
	starts.Each(func(o kadm.ListedOffset) { from[o.Partition] = o.Offset })
	ends.Each(func(o kadm.ListedOffset) { to[o.Partition] = o.Offset })
	return from, to, nil
}

// ReadTo reads each partition from from[p] up to (not including) to[p], calls fn for every data
// record in order, and returns once every partition reached its end. It joins no group.
//
// The only way a partition finishes is that its record at to[p]-1 arrives. If a whole
// caughtUpWindow passes with no records while partitions are still open (a cold first fetch, a
// leader moving after a broker died), ReadTo returns a *NotCaughtUpError instead of nil: a
// caller like the stats restore would otherwise carry on with partial state and never repair it.
// Compaction can't remove that record: Kafka never compacts the active segment, and a segment
// only rolls when something is appended after it, so the record at to[p]-1 stays readable.
//
// It reads read_committed AND keeps control records. On a transactional topic the last offset
// before `to` is always a commit or abort marker, never a data record, so seeing the marker is
// the only reliable way to know a partition is finished.
func ReadTo(ctx context.Context, brokers []string, topic string, from, to map[int32]int64, fn func(*kgo.Record)) error {
	start := map[int32]kgo.Offset{}
	for p, offset := range from {
		if to[p] > offset {
			start[p] = kgo.NewOffset().At(offset)
		}
	}
	if len(start) == 0 {
		return nil
	}
	cl, err := kgo.NewClient(kgo.SeedBrokers(brokers...),
		kgo.ConsumePartitions(map[string]map[int32]kgo.Offset{topic: start}),
		kgo.FetchIsolationLevel(kgo.ReadCommitted()),
		kgo.KeepControlRecords(),
		kgo.FetchMaxWait(fetchMaxWait))
	if err != nil {
		return err
	}
	defer cl.Close()
	if err := checkTopicExists(ctx, cl, topic); err != nil {
		return err
	}
	return readUntilEnds(ctx, cl, topic, start, to, fn)
}

// checkTopicExists asks the brokers about topic first, because franz-go never reports a missing
// topic as a fetch error: it waits for the topic to appear, which would look like "caught up".
func checkTopicExists(ctx context.Context, cl *kgo.Client, topic string) error {
	details, err := kadm.NewClient(cl).ListTopics(ctx, topic)
	if err != nil {
		return err
	}
	if err := details[topic].Err; err != nil {
		return fmt.Errorf("topic %s: %w", topic, err)
	}
	return nil
}

// readUntilEnds polls until the record at to[p]-1 of every partition in open has arrived. A
// whole caughtUpWindow with nothing new fails the read with the partitions still open (see ReadTo).
func readUntilEnds(ctx context.Context, cl *kgo.Client, topic string, open map[int32]kgo.Offset, to map[int32]int64, fn func(*kgo.Record)) error {
	for len(open) > 0 {
		fetches, err := pollWindow(ctx, cl)
		if err != nil {
			return err
		}
		if fetches.NumRecords() == 0 {
			return notCaughtUp(topic, open, to)
		}
		fetches.EachRecord(func(r *kgo.Record) {
			if r.Offset >= to[r.Partition] {
				return
			}
			if !r.Attrs.IsControl() {
				fn(r)
			}
			if r.Offset+1 >= to[r.Partition] {
				delete(open, r.Partition)
			}
		})
	}
	return nil
}

// pollWindow polls for at most caughtUpWindow. An empty result with no error means the window
// passed quietly. Any real fetch error is returned with its topic and partition, because
// otherwise the caller would only see a timeout and lose the broker's reason.
func pollWindow(ctx context.Context, cl *kgo.Client) (kgo.Fetches, error) {
	pollCtx, cancel := context.WithTimeout(ctx, caughtUpWindow)
	defer cancel()
	fetches := cl.PollFetches(pollCtx)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	for _, fe := range fetches.Errors() {
		if errors.Is(fe.Err, context.DeadlineExceeded) || errors.Is(fe.Err, context.Canceled) {
			continue
		}
		return nil, fmt.Errorf("fetch %s p%d: %w", fe.Topic, fe.Partition, fe.Err)
	}
	return fetches, nil
}

// NotCaughtUpError says ReadTo stopped hearing from the brokers before some partitions reached
// their end. Open maps each unfinished partition to the offset it should have read up to.
type NotCaughtUpError struct {
	Topic string
	Open  map[int32]int64
}

// Error lists the unfinished partitions in order, so an operator sees which ones to look at.
func (e *NotCaughtUpError) Error() string {
	parts := slices.Sorted(maps.Keys(e.Open))
	names := make([]string, len(parts))
	for i, p := range parts {
		names[i] = fmt.Sprintf("p%d (up to offset %d)", p, e.Open[p])
	}
	return fmt.Sprintf("%s: not caught up on %s after %s with no records", e.Topic, strings.Join(names, ", "), caughtUpWindow)
}

// notCaughtUp builds the error for the partitions still in open.
func notCaughtUp(topic string, open map[int32]kgo.Offset, to map[int32]int64) error {
	targets := map[int32]int64{}
	for p := range open {
		targets[p] = to[p]
	}
	return &NotCaughtUpError{Topic: topic, Open: targets}
}
