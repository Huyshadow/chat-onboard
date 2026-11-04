package bus

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/huydang/backend/internal/metrics"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/store"
	"github.com/twmb/franz-go/pkg/kerr"
	"github.com/twmb/franz-go/pkg/kgo"
)

// Outbox is the part of the store a pump needs. *store.Store implements it.
type Outbox interface {
	OutboxPartition(ctx context.Context, p, limit int) ([]proto.Message, error)
	DeleteOutbox(ctx context.Context, keys []store.OutboxKey) error
}

// Producer publishes one batch of messages as ONE Kafka transaction: either every message is
// in the topic, or none is visible to read_committed consumers. KafkaProducer implements it.
type Producer interface {
	Publish(ctx context.Context, msgs []proto.Message) error
	Close()
}

// Pump tuning (D11, D15).
const (
	BatchSize  = 500
	PollEvery  = time.Second
	MaxBackoff = 30 * time.Second
)

// deleteTimeout bounds the DELETE after a commit. It runs even during shutdown (see Once), so
// it needs its own limit in case Postgres doesn't answer.
const deleteTimeout = 5 * time.Second

// Pump moves one partition's outbox rows into Kafka, in order. Exactly one pump per partition
// runs in the whole cluster (the lease owner's), which is what makes the order structural (D7).
type Pump struct {
	P    int
	out  Outbox
	prod Producer
	wake chan struct{}

	// AfterPublish runs after the Kafka commit and before the DELETE: the dual-write gap (D14).
	// The demo flag --chaos-crash-after-publish exits the process here. An error stops the
	// batch before DELETE, so its rows are published again later.
	AfterPublish func() error

	// Sleep waits d or until ctx ends. Tests replace it so backoff doesn't slow them down.
	Sleep func(ctx context.Context, d time.Duration)
}

// NewPump builds the pump for partition p.
func NewPump(p int, out Outbox, prod Producer) *Pump {
	return &Pump{P: p, out: out, prod: prod, wake: make(chan struct{}, 1), Sleep: sleepCtx}
}

// Wake asks the pump to look at the outbox now instead of at the next poll. It never blocks,
// and many wakes in a row collapse into one (the channel holds one token).
func (p *Pump) Wake() {
	select {
	case p.wake <- struct{}{}:
	default:
	}
}

// Once publishes one batch: read up to BatchSize rows, publish them as one transaction, then
// delete them. Rows are deleted only after Kafka has them durably (D13). Returns rows moved.
//
// The DELETE ignores ctx's cancellation: once Kafka has committed the batch, a shutdown that
// starts now should still delete the rows, or the next owner publishes them a second time.
func (p *Pump) Once(ctx context.Context) (int, error) {
	msgs, err := p.out.OutboxPartition(ctx, p.P, BatchSize)
	if err != nil || len(msgs) == 0 {
		return 0, err
	}
	if err := p.prod.Publish(ctx, msgs); err != nil {
		return 0, err
	}
	if p.AfterPublish != nil {
		if err := p.AfterPublish(); err != nil {
			return 0, err
		}
	}
	deleteCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), deleteTimeout)
	defer cancel()
	return len(msgs), p.out.DeleteOutbox(deleteCtx, keysOf(msgs))
}

// Run calls Once until ctx ends. A full batch means more rows are waiting, so it goes again at
// once; otherwise it waits for a wake or the poll. A failure retries the SAME rows after a
// backoff: skipping one could reorder its conversation (D15). A fenced producer is final: Run
// returns, because a newer owner of this partition exists (D12). An error while shutting down
// is the shutdown itself, not a failed publish, so Run returns without warning about it.
func (p *Pump) Run(ctx context.Context) error {
	failures := 0
	for ctx.Err() == nil {
		n, err := p.Once(ctx)
		switch {
		case ctx.Err() != nil:
			return nil
		case err == nil:
			failures = 0
			if n < BatchSize {
				p.waitForWork(ctx)
			}
		case IsFenced(err):
			return err
		default:
			failures++
			metrics.PumpRetries.Add(1)
			slog.Warn("pump: publish failed, retrying the same rows", "partition", p.P,
				"attempt", failures, "err", err, "hint", Hint(err))
			p.Sleep(ctx, Backoff(failures))
		}
	}
	return nil
}

// waitForWork blocks until a wake, the poll interval, or ctx ending.
func (p *Pump) waitForWork(ctx context.Context) {
	t := time.NewTimer(PollEvery)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-p.wake:
	case <-t.C:
	}
}

// keysOf lists the outbox keys of msgs.
func keysOf(msgs []proto.Message) []store.OutboxKey {
	keys := make([]store.OutboxKey, len(msgs))
	for i, m := range msgs {
		keys[i] = store.OutboxKey{ConvID: m.ConvID, Seq: m.Seq}
	}
	return keys
}

// Backoff is 1s, 2s, 4s… capped at MaxBackoff. attempt starts at 1.
func Backoff(attempt int) time.Duration {
	d := time.Second
	for i := 1; i < attempt && d < MaxBackoff; i++ {
		d *= 2
	}
	return min(d, MaxBackoff)
}

// IsFenced reports whether err means "another producer with this transactional id took over".
// Kafka raises the producer epoch when a new owner initialises the id; the old one gets one of
// these on its next request (D12), the same idea as partition_epoch fencing in Postgres.
func IsFenced(err error) bool {
	return errors.Is(err, kerr.ProducerFenced) || errors.Is(err, kerr.InvalidProducerEpoch)
}

// Hint returns one line telling a person how to fix err, or "" if there's nothing to do but wait.
func Hint(err error) string {
	switch {
	case errors.Is(err, kerr.UnknownTopicOrPartition):
		return "topic missing: run `bin/zalo kafka init`"
	case errors.Is(err, kerr.NotEnoughReplicas), errors.Is(err, kerr.NotEnoughReplicasAfterAppend):
		return "fewer in-sync replicas than min.insync.replicas: start the stopped broker(s)"
	case errors.Is(err, kgo.ErrRecordTimeout), errors.Is(err, context.DeadlineExceeded):
		return "brokers not answering: is `docker compose --profile kafka` up?"
	}
	return ""
}

// sleepCtx waits d, or less if ctx ends first.
func sleepCtx(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}
