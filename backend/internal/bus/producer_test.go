package bus

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/sequencer"
	"github.com/huydang/backend/internal/store"
	"github.com/huydang/backend/internal/testenv"
	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kgo"
)

// newProducer opens partition p's transactional producer and closes it after the test.
func newProducer(t *testing.T, brokers []string, tp Topics, p int) *KafkaProducer {
	t.Helper()
	prod, err := NewKafkaProducer(brokers, tp, p)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(prod.Close)
	return prod
}

// decodedSeqs renders records as "conv#seq" in offset order.
func decodedSeqs(t *testing.T, recs []*kgo.Record) string {
	t.Helper()
	var msgs []proto.Message
	for _, r := range recs {
		m, err := Decode(r)
		if err != nil {
			t.Fatal(err)
		}
		msgs = append(msgs, m)
	}
	return seqsOf(msgs)
}

// openStore gives the test a Store on the reset test database.
func openStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(context.Background(), testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	return st
}

// appendN commits seq 1..n of conv from alice's phone (each with its outbox row).
func appendN(t *testing.T, st *store.Store, conv int64, n int) {
	t.Helper()
	for i := 1; i <= n; i++ {
		_, _, err := st.Append(context.Background(), store.NewMessage{ConvID: conv, Seq: int64(i), Epoch: 1,
			Partition: sequencer.PartitionOf(conv), SenderUser: "alice", SenderDevice: "phone",
			ClientMsgID: fmt.Sprintf("c%d-%d", conv, i), Body: fmt.Sprintf("m%d", i)})
		if err != nil {
			t.Fatal(err)
		}
	}
}

// TestPublishLandsInConvPartition: a batch lands in its partition, in order, readable.
func TestPublishLandsInConvPartition(t *testing.T) {
	tp, brokers, adm := newTopics(t)
	prod := newProducer(t, brokers, tp, 1)
	if err := prod.Publish(context.Background(), []proto.Message{m(1, 1), m(17, 1), m(1, 2)}); err != nil {
		t.Fatal(err)
	}
	recs := waitRecords(t, brokers, adm, tp.Committed(), 3)
	for _, r := range recs {
		if r.Partition != 1 {
			t.Fatalf("record in partition %d, want 1", r.Partition)
		}
	}
	if got := decodedSeqs(t, recs); got != "1#1 17#1 1#2" {
		t.Fatalf("topic = %s", got)
	}
}

// TestOldOwnerIsFenced (D12, drill 5): a second producer with the same transactional id
// fences the first. The old owner's write never becomes visible.
//
// If RED shows a different kerr value than ProducerFenced / InvalidProducerEpoch (Kafka 4's
// transaction protocol v2 can change which one a client sees), add exactly that value to
// IsFenced and say so in its comment.
func TestOldOwnerIsFenced(t *testing.T) {
	tp, brokers, adm := newTopics(t)
	ctx := context.Background()
	old := newProducer(t, brokers, tp, 5)
	if err := old.Publish(ctx, []proto.Message{m(5, 1)}); err != nil {
		t.Fatal(err)
	}
	successor := newProducer(t, brokers, tp, 5)
	if err := successor.Publish(ctx, []proto.Message{m(5, 2)}); err != nil {
		t.Fatal(err)
	}
	err := old.Publish(ctx, []proto.Message{m(5, 99)})
	if !IsFenced(err) {
		t.Fatalf("old owner's publish = %v, want fenced", err)
	}
	if got := decodedSeqs(t, waitRecords(t, brokers, adm, tp.Committed(), 2)); got != "5#1 5#2" {
		t.Fatalf("topic = %s, want 5#1 5#2 (never 5#99)", got)
	}
}

// TestMissingTopicHint (Review Focus 2): with no `kafka init`, publishing fails with an error
// whose hint names the fix.
func TestMissingTopicHint(t *testing.T) {
	brokers := testenv.Kafka(t)
	prod := newProducer(t, brokers, Topics{Prefix: fmt.Sprintf("missing.%d.", rand.Int64())}, 1)
	err := prod.Publish(context.Background(), []proto.Message{m(1, 1)})
	if err == nil || !strings.Contains(Hint(err), "kafka init") {
		t.Fatalf("err = %v, hint = %q; want the kafka init hint", err, Hint(err))
	}
	cl, kerr := kgo.NewClient(kgo.SeedBrokers(brokers...))
	if kerr != nil {
		t.Fatal(kerr)
	}
	adm := kadm.NewClient(cl)
	tp := Topics{Prefix: prod.topics.Prefix}
	t.Cleanup(func() {
		dropKafka(adm, tp)
		cl.Close()
	})
	if err := Init(context.Background(), adm, tp); err != nil {
		t.Fatal(err)
	}
	if err := prod.Publish(context.Background(), []proto.Message{m(1, 1)}); err != nil {
		t.Fatalf("publish after Init on the same producer: %v", err)
	}
	if got := decodedSeqs(t, waitRecords(t, brokers, adm, tp.Committed(), 1)); got != "1#1" {
		t.Fatalf("topic = %s, want exactly 1#1", got)
	}
}

// TestPumpDeletesOnlyAfterCommit (D13): during AfterPublish (Kafka committed, DELETE not yet
// run) the rows are still in Postgres; after Once they are gone and in the topic.
func TestPumpDeletesOnlyAfterCommit(t *testing.T) {
	tp, brokers, adm := newTopics(t)
	st := openStore(t)
	ctx := context.Background()
	appendN(t, st, 1, 3)
	pump := NewPump(1, st, newProducer(t, brokers, tp, 1))
	during := -1
	pump.AfterPublish = func() error {
		rows, err := st.OutboxPartition(ctx, 1, 10)
		during = len(rows)
		return err
	}
	if n, err := pump.Once(ctx); err != nil || n != 3 {
		t.Fatalf("Once = %d, %v", n, err)
	}
	if during != 3 {
		t.Fatalf("%d rows during AfterPublish, want 3: rows must outlive the Kafka commit", during)
	}
	if left, _ := st.OutboxPartition(ctx, 1, 10); len(left) != 0 {
		t.Fatalf("%d rows left after Once", len(left))
	}
	if got := decodedSeqs(t, waitRecords(t, brokers, adm, tp.Committed(), 3)); got != "1#1 1#2 1#3" {
		t.Fatalf("topic = %s", got)
	}
}

// TestCrashAfterPublishRepublishes (D14, drill 4): a crash between commit and DELETE leaves
// the rows, so the next pump publishes them again: duplicates in the topic, by design.
func TestCrashAfterPublishRepublishes(t *testing.T) {
	tp, brokers, adm := newTopics(t)
	st := openStore(t)
	ctx := context.Background()
	appendN(t, st, 1, 2)
	pump := NewPump(1, st, newProducer(t, brokers, tp, 1))
	errChaos := errors.New("chaos: crash after publish")
	pump.AfterPublish = func() error { return errChaos }
	if _, err := pump.Once(ctx); !errors.Is(err, errChaos) {
		t.Fatalf("first Once = %v", err)
	}
	pump.AfterPublish = nil
	if n, err := pump.Once(ctx); err != nil || n != 2 {
		t.Fatalf("second Once = %d, %v", n, err)
	}
	if got := decodedSeqs(t, waitRecords(t, brokers, adm, tp.Committed(), 4)); got != "1#1 1#2 1#1 1#2" {
		t.Fatalf("topic = %s, want the batch twice", got)
	}
}
