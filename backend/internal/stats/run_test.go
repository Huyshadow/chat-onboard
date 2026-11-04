package stats

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/bus"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/testenv"
	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kgo"
)

// latest remembers the newest Stat per conversation reported by onCommit.
type latest struct {
	mu sync.Mutex
	by map[int64]Stat
}

// record is an onCommit callback.
func (l *latest) record(changed []Stat) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, s := range changed {
		l.by[s.ConvID] = s
	}
}

// get returns the newest Stat for conv.
func (l *latest) get(conv int64) Stat {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.by[conv]
}

// runStats runs Run in the background; the returned stop cancels it and waits.
func runStats(t *testing.T, brokers []string, tp bus.Topics, instance string, l *latest) (stop func()) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		if err := Run(ctx, brokers, tp, instance, l.record); err != nil {
			t.Errorf("Run %s: %v", instance, err)
		}
	}()
	stop = func() { cancel(); <-done }
	t.Cleanup(func() { cancel(); <-done })
	return stop
}

// kafkaClient returns a client, its admin and a random test prefix. When the test ends it
// deletes every topic and group under the prefix and only then closes the client: a deferred
// Close would run first and make the deletes fail silently. Delete errors are ignored, since a
// topic or group the test never created doesn't exist.
func kafkaClient(t *testing.T, brokers []string) (*kgo.Client, *kadm.Client, bus.Topics) {
	t.Helper()
	cl, err := kgo.NewClient(kgo.SeedBrokers(brokers...), kgo.RecordPartitioner(kgo.ManualPartitioner()))
	if err != nil {
		t.Fatal(err)
	}
	adm := kadm.NewClient(cl)
	tp := bus.Topics{Prefix: fmt.Sprintf("test.%d.", rand.Int64())}
	t.Cleanup(func() {
		adm.DeleteTopics(context.Background(), tp.Committed(), tp.DLQ(), tp.Stats(), tp.DrillISR3())
		adm.DeleteGroups(context.Background(), tp.Groups()...)
		cl.Close()
	})
	return cl, adm, tp
}

// TestCounterExactAfterRestart (D23-D25): counts are exact across a restart. Run 2 must
// restore run 1's counts from conv.stats (otherwise it would only count the new records),
// and republished records are never counted twice.
func TestCounterExactAfterRestart(t *testing.T) {
	brokers := testenv.Kafka(t)
	cl, adm, tp := kafkaClient(t, brokers)
	if err := bus.Init(context.Background(), adm, tp); err != nil {
		t.Fatal(err)
	}

	produce := func(msgs ...proto.Message) {
		for _, m := range msgs {
			r, _ := bus.Record(tp, m)
			if err := cl.ProduceSync(context.Background(), r).FirstErr(); err != nil {
				t.Fatal(err)
			}
		}
	}
	var first []proto.Message
	for seq := int64(1); seq <= 50; seq++ {
		first = append(first, msg(1, seq))
	}
	first = append(first, proto.Message{ConvID: 1, Seq: 51, Kind: proto.KindRecall, RefSeq: 3})
	first = append(first, msg(1, 10), msg(1, 20)) // relay republishes
	produce(first...)

	run1 := &latest{by: map[int64]Stat{}}
	stop := runStats(t, brokers, tp, "a", run1)
	testenv.Eventually(t, 30*time.Second, "run 1 counts conv 1 up to seq 51", func() bool { return run1.get(1).LastSeq == 51 })
	stop()

	var second []proto.Message
	for seq := int64(52); seq <= 60; seq++ {
		second = append(second, msg(1, seq))
	}
	second = append(second, msg(1, 55)) // republish
	produce(second...)

	run2 := &latest{by: map[int64]Stat{}}
	runStats(t, brokers, tp, "b", run2)
	testenv.Eventually(t, 30*time.Second, "run 2 reaches seq 60", func() bool { return run2.get(1).LastSeq == 60 })
	if s := run2.get(1); s.Messages != 59 || s.Recalls != 1 {
		t.Fatalf("final stat = %+v, want 59 messages and 1 recall", s)
	}
	assertTopicStat(t, brokers, adm, tp, 59)
}

// assertTopicStat checks the newest conv.stats value for conv 1 says messages.
func assertTopicStat(t *testing.T, brokers []string, adm *kadm.Client, tp bus.Topics, messages int64) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	from, to, err := bus.Bounds(ctx, adm, tp.Stats())
	if err != nil {
		t.Fatal(err)
	}
	var newest Stat
	err = bus.ReadTo(ctx, brokers, tp.Stats(), from, to, func(r *kgo.Record) {
		var s Stat
		if json.Unmarshal(r.Value, &s) == nil && s.ConvID == 1 && s.LastSeq >= newest.LastSeq {
			newest = s
		}
	})
	if err != nil || newest.Messages != messages {
		t.Fatalf("conv.stats newest = %+v, err %v; want %d messages", newest, err, messages)
	}
}

// TestRestoreFailureStopsRun: if restore can't read conv.stats, Run must return the error
// instead of counting from empty state, which would write low counts into the compacted topic
// that every later restore would then trust.
func TestRestoreFailureStopsRun(t *testing.T) {
	brokers := testenv.Kafka(t)
	_, adm, tp := kafkaClient(t, brokers)
	if _, err := adm.CreateTopic(context.Background(), bus.Partitions, -1, nil, tp.Committed()); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- Run(ctx, brokers, tp, "a", nil) }()
	select {
	case err := <-result:
		if err == nil {
			t.Fatal("Run returned nil after a failed restore")
		}
		t.Logf("Run stopped with: %v", err)
	case <-time.After(30 * time.Second):
		cancel()
		<-result
		t.Fatal("Run kept going after a failed restore (conv.stats does not exist)")
	}
}
