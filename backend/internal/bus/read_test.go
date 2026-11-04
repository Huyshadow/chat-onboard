package bus

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/huydang/backend/internal/testenv"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kerr"
	"github.com/twmb/franz-go/pkg/kgo"
)

// TestReadToSurfacesFetchError: a topic that doesn't exist must return the broker's error
// quickly, not a bare "context deadline exceeded" after the whole timeout.
func TestReadToSurfacesFetchError(t *testing.T) {
	_, brokers, _ := newTopics(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	start := time.Now()
	err := ReadTo(ctx, brokers, "no.such.topic", map[int32]int64{0: 0}, map[int32]int64{0: 1}, func(*kgo.Record) {})
	if err == nil || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want the broker's fetch error", err)
	}
	if time.Since(start) > 10*time.Second {
		t.Fatalf("took %v, want a quick failure", time.Since(start))
	}
}

// TestReadToFailsWhenNotCaughtUp: `to` is past the last record that will ever exist. ReadTo
// must deliver the record it got, then fail within a few seconds with an error naming the
// partition it never finished, because returning nil would pass partial state off as complete.
func TestReadToFailsWhenNotCaughtUp(t *testing.T) {
	tp, brokers, adm := newTopics(t)
	cl, err := kgo.NewClient(kgo.SeedBrokers(brokers...), kgo.RecordPartitioner(kgo.ManualPartitioner()))
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close()
	r, _ := Record(tp, proto.Message{ConvID: 1, Seq: 1})
	if err := cl.ProduceSync(context.Background(), r).FirstErr(); err != nil {
		t.Fatal(err)
	}
	waitRecords(t, brokers, adm, tp.Committed(), 1)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	var got int
	start := time.Now()
	err = ReadTo(ctx, brokers, tp.Committed(), map[int32]int64{1: 0}, map[int32]int64{1: 100}, func(*kgo.Record) { got++ })
	var notCaughtUp *NotCaughtUpError
	if !errors.As(err, &notCaughtUp) || notCaughtUp.Open[1] != 100 || got != 1 {
		t.Fatalf("got %d records, err %v; want 1 record and a NotCaughtUpError naming p1 up to 100", got, err)
	}
	if time.Since(start) > 10*time.Second {
		t.Fatalf("took %v, want a few seconds", time.Since(start))
	}
}

// TestBoundsMissingTopicErrors: a topic that doesn't exist is an error, not an empty topic.
func TestBoundsMissingTopicErrors(t *testing.T) {
	_, _, adm := newTopics(t)
	if _, _, err := Bounds(context.Background(), adm, "no.such.topic.zl"); err == nil {
		t.Fatal("Bounds on a missing topic returned nil error")
	}
}

// TestReadToFinishesOnCompactedTopic: once the log cleaner has removed old values from a
// compacted topic (like conv.stats), ReadTo still finishes on the offset path, because the
// record at to-1 sits in the active segment, which Kafka never compacts.
func TestReadToFinishesOnCompactedTopic(t *testing.T) {
	tp, brokers, adm := newTopics(t)
	topic := tp.Prefix + "compacted"
	configs := map[string]*string{
		"cleanup.policy":            kadm.StringPtr("compact"),
		"segment.ms":                kadm.StringPtr("100"),
		"min.cleanable.dirty.ratio": kadm.StringPtr("0.01"),
		"min.compaction.lag.ms":     kadm.StringPtr("0"),
	}
	// The name is random, so "already exists" can only mean the admin client retried a create
	// the broker had already applied (seen under -race load): the topic is ours either way.
	if _, err := adm.CreateTopic(context.Background(), 1, -1, configs, topic); err != nil && !errors.Is(err, kerr.TopicAlreadyExists) {
		t.Fatal(err)
	}
	t.Cleanup(func() { adm.DeleteTopics(context.Background(), topic) })
	const rounds = 10
	writeRounds(t, brokers, topic, rounds)
	testenv.Eventually(t, 45*time.Second, "the log cleaner compacts "+topic, func() bool {
		newest, records := readNewest(t, brokers, adm, topic)
		return records < 2*rounds && newest["a"] == fmt.Sprint(rounds-1) && newest["b"] == fmt.Sprint(rounds-1)
	})
}

// writeRounds writes keys a and b once per round, each round in its own transaction and with a
// pause between rounds, so the segments roll and older values become compactable.
func writeRounds(t *testing.T, brokers []string, topic string, rounds int) {
	t.Helper()
	cl, err := kgo.NewClient(kgo.SeedBrokers(brokers...), kgo.TransactionalID(topic+".writer"), kgo.DefaultProduceTopic(topic))
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close()
	ctx := context.Background()
	for i := range rounds {
		if err := cl.BeginTransaction(); err != nil {
			t.Fatal(err)
		}
		value := []byte(fmt.Sprint(i))
		if err := cl.ProduceSync(ctx, &kgo.Record{Key: []byte("a"), Value: value}, &kgo.Record{Key: []byte("b"), Value: value}).FirstErr(); err != nil {
			t.Fatal(err)
		}
		if err := cl.EndTransaction(ctx, kgo.TryCommit); err != nil {
			t.Fatal(err)
		}
		time.Sleep(300 * time.Millisecond)
	}
}

// readNewest reads topic to its last stable offset and returns the newest value per key and
// how many data records it saw. Any ReadTo error fails the test.
func readNewest(t *testing.T, brokers []string, adm *kadm.Client, topic string) (map[string]string, int) {
	t.Helper()
	newest := map[string]string{}
	records := 0
	for _, r := range readAll(t, brokers, adm, topic) {
		newest[string(r.Key)] = string(r.Value)
		records++
	}
	return newest, records
}
