package bus

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strconv"
	"time"

	"github.com/huydang/backend/internal/metrics"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/sequencer"
	"github.com/twmb/franz-go/pkg/kgo"
)

// Deliverer fans one committed message out. *fanout.Fanout implements it, unchanged since ZL-M1.
type Deliverer interface {
	Deliver(ctx context.Context, m proto.Message) error
}

// MemberLister answers "who is in this conversation?". *store.Store implements it.
type MemberLister interface {
	Members(ctx context.Context, convID int64) ([]string, error)
}

// DeadLetters parks a record the consumer gave up on.
type DeadLetters interface {
	Send(ctx context.Context, r *kgo.Record, reason string) error
}

// handler processes one partition's records strictly in order (D18).
type handler struct {
	fan     Deliverer
	members MemberLister
	dlq     DeadLetters
	sleep   func(ctx context.Context, d time.Duration)
	lastSeq map[int64]int64 // conv → highest seq delivered in this assignment (D20)
}

// newHandler builds a handler with an empty lastSeq: it starts fresh on every assignment.
func newHandler(fan Deliverer, members MemberLister, dlq DeadLetters) *handler {
	return &handler{fan: fan, members: members, dlq: dlq, sleep: sleepCtx, lastSeq: map[int64]int64{}}
}

// handle returns nil once it is finished with r: delivered, skipped as a repeat, or parked in
// the DLQ. Only then may the caller commit r's offset. Two kinds of failure, two answers:
//   - poison (r can never succeed): park it in the DLQ and move on, so one bad record can't
//     stop the partition forever (D22);
//   - outage (Redis/Postgres/Kafka unreachable): retry the SAME record with backoff until it
//     works. Sending outage victims to the DLQ would just move the backlog somewhere harder to
//     replay (D21).
//
// It returns an error only when ctx ends (revoke or shutdown); the offset is then not committed.
func (h *handler) handle(ctx context.Context, r *kgo.Record) error {
	for attempt := 1; ; attempt++ {
		err := h.try(ctx, r)
		var poison *PoisonError
		if errors.As(err, &poison) {
			err = h.dlq.Send(ctx, r, poison.Reason)
		}
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		metrics.DeliveryRetries.Add(1)
		slog.Warn("delivery: outage, retrying the same record", "partition", r.Partition,
			"offset", r.Offset, "attempt", attempt, "err", err)
		h.sleep(ctx, Backoff(attempt))
	}
}

// try is one attempt: decode, skip a repeat, refuse a conversation nobody is in, deliver.
func (h *handler) try(ctx context.Context, r *kgo.Record) error {
	m, err := Decode(r)
	if err != nil {
		return err
	}
	if m.Seq <= h.lastSeq[m.ConvID] {
		return nil // a relay republish (D14); delivering it again would be harmless but useless
	}
	members, err := h.members.Members(ctx, m.ConvID)
	if err != nil {
		return err
	}
	if len(members) == 0 {
		return &PoisonError{Reason: fmt.Sprintf("conversation %d has no members", m.ConvID)}
	}
	if err := h.fan.Deliver(ctx, m); err != nil {
		return err
	}
	if len(h.lastSeq) >= maxTracked {
		// lastSeq only saves repeat deliveries (D20); forgetting it costs a few harmless repeats,
		// while keeping it would grow by one entry per conversation forever (ZL-M6, audit P4).
		clear(h.lastSeq)
	}
	h.lastSeq[m.ConvID] = m.Seq
	return nil
}

// maxTracked caps how many conversations a partition's handler remembers in lastSeq.
const maxTracked = 10_000

// DeadLetter copies r for the DLQ: same key, value and headers, plus four headers saying why
// and where it came from (D22). attempts counts how many times it has been parked.
func DeadLetter(t Topics, r *kgo.Record, reason string) *kgo.Record {
	attempts := 1
	if n, err := strconv.Atoi(Header(r, HeaderAttempts)); err == nil {
		attempts = n + 1
	}
	headers := without(r.Headers, HeaderError, HeaderSrcPartition, HeaderSrcOffset, HeaderAttempts)
	headers = append(headers,
		kgo.RecordHeader{Key: HeaderError, Value: []byte(reason)},
		kgo.RecordHeader{Key: HeaderSrcPartition, Value: []byte(strconv.Itoa(int(r.Partition)))},
		kgo.RecordHeader{Key: HeaderSrcOffset, Value: []byte(strconv.FormatInt(r.Offset, 10))},
		kgo.RecordHeader{Key: HeaderAttempts, Value: []byte(strconv.Itoa(attempts))})
	return &kgo.Record{Topic: t.DLQ(), Partition: 0, Key: r.Key, Value: r.Value, Headers: headers}
}

// Redriven turns a DLQ record back into a msg.committed record for its conversation's
// partition. The error headers go; attempts stays, so a record that fails again shows 2.
func Redriven(t Topics, r *kgo.Record) (*kgo.Record, error) {
	conv, err := ConvOf(r.Key)
	if err != nil {
		return nil, err
	}
	headers := without(r.Headers, HeaderError, HeaderSrcPartition, HeaderSrcOffset)
	return &kgo.Record{Topic: t.Committed(), Partition: int32(sequencer.PartitionOf(conv)),
		Key: r.Key, Value: r.Value, Headers: headers}, nil
}

// without returns a copy of headers minus the named keys.
func without(headers []kgo.RecordHeader, keys ...string) []kgo.RecordHeader {
	return slices.DeleteFunc(slices.Clone(headers), func(h kgo.RecordHeader) bool {
		return slices.Contains(keys, h.Key)
	})
}
