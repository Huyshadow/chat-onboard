package bus

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/twmb/franz-go/pkg/kgo"
)

// publishTimeout bounds one batch (produce + commit). Without it a dead cluster would block
// the pump forever instead of letting it back off and log.
const publishTimeout = 15 * time.Second

// cleanupTimeout bounds aborting a failed batch; short so a dead cluster still lets the pump back off.
const cleanupTimeout = 5 * time.Second

// txnIDFor names partition p's transactional producer. Every core uses the same id for p: the id,
// not the process, owns p's writes, so whichever core initialises it last fences the others.
func txnIDFor(t Topics, p int) string { return t.Name(fmt.Sprintf("zalo-relay-p%d", p)) }

// KafkaProducer is a transactional, idempotent producer for one partition (D12):
// acks=all + idempotence means no lost or duplicated record inside one session; the
// transaction means a batch is all-or-nothing for read_committed consumers.
type KafkaProducer struct {
	opts   []kgo.Opt
	cl     *kgo.Client
	topics Topics
	txnID  string
}

// NewKafkaProducer builds the producer for partition p. It doesn't contact Kafka yet: a core
// whose brokers are down still starts, and Publish reports the problem (Review Focus 1).
func NewKafkaProducer(brokers []string, t Topics, p int) (*KafkaProducer, error) {
	opts := []kgo.Opt{
		kgo.SeedBrokers(brokers...),
		kgo.TransactionalID(txnIDFor(t, p)),
		kgo.TransactionTimeout(10 * time.Second),
		kgo.RecordPartitioner(kgo.ManualPartitioner()),
		kgo.RequiredAcks(kgo.AllISRAcks()),
		kgo.RecordDeliveryTimeout(10 * time.Second),
	}
	cl, err := kgo.NewClient(opts...)
	if err != nil {
		return nil, err
	}
	return &KafkaProducer{opts: opts, cl: cl, topics: t, txnID: txnIDFor(t, p)}, nil
}

// Publish writes msgs in order as one transaction and returns nil only after it committed.
func (k *KafkaProducer) Publish(ctx context.Context, msgs []proto.Message) error {
	ctx, cancel := context.WithTimeout(ctx, publishTimeout)
	defer cancel()
	if err := k.cl.BeginTransaction(); err != nil {
		return k.resetAfterFailure(ctx, err)
	}
	if err := k.produceAll(ctx, msgs); err != nil {
		return k.resetAfterFailure(ctx, err)
	}
	// A cancel mid-EndTransaction leaves the outcome unknown; that ends in a republish, which consumers tolerate (D14).
	if err := k.cl.EndTransaction(ctx, kgo.TryCommit); err != nil {
		return k.resetAfterFailure(ctx, err)
	}
	return nil
}

// produceAll sends every record and waits for all acks. ProduceSync keeps call order, and the
// idempotent producer keeps that order on the broker, so the partition gets msgs in order.
func (k *KafkaProducer) produceAll(ctx context.Context, msgs []proto.Message) error {
	recs := make([]*kgo.Record, 0, len(msgs))
	for _, m := range msgs {
		r, err := Record(k.topics, m)
		if err != nil {
			return err
		}
		recs = append(recs, r)
	}
	return k.cl.ProduceSync(ctx, recs...).FirstErr()
}

// resetAfterFailure cleans up after a failed batch so the next Publish starts clean, and
// returns err. It runs on its own context: the Publish one is often the very thing that
// expired, and cleanup must not fail on that alone. A fenced client is finished (the manager
// closes it); that includes a fence found only while aborting, because rebuilding the client
// would re-initialise the id and fence the real successor (D12). Otherwise it aborts the open
// transaction, and if even that fails, replaces the client.
func (k *KafkaProducer) resetAfterFailure(ctx context.Context, err error) error {
	if IsFenced(err) {
		return err
	}
	rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), cleanupTimeout)
	defer cancel()
	abortErr := k.cl.AbortBufferedRecords(rctx)
	if abortErr == nil {
		abortErr = k.cl.EndTransaction(rctx, kgo.TryAbort)
	}
	if abortErr == nil {
		return err
	}
	if IsFenced(abortErr) {
		return errors.Join(err, abortErr)
	}
	slog.Warn("producer: abort failed; starting a fresh producer", "txn_id", k.txnID, "err", abortErr)
	k.cl.Close()
	cl, newErr := kgo.NewClient(k.opts...)
	if newErr != nil {
		return errors.Join(err, newErr)
	}
	k.cl = cl
	return err
}

// Close releases the client's connections.
func (k *KafkaProducer) Close() { k.cl.Close() }
