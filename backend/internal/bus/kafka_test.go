package bus

import (
	"context"
	"fmt"
	"math/rand/v2"
	"slices"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/testenv"
	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kgo"
)

// newTopics creates this test's own topics under a random prefix and deletes them afterwards,
// so tests never touch demo topics and can run next to a demo.
func newTopics(t *testing.T) (Topics, []string, *kadm.Client) {
	t.Helper()
	brokers := testenv.Kafka(t)
	cl, err := kgo.NewClient(kgo.SeedBrokers(brokers...))
	if err != nil {
		t.Fatal(err)
	}
	adm := kadm.NewClient(cl)
	tp := Topics{Prefix: fmt.Sprintf("test.%d.", rand.Int64())}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := Init(ctx, adm, tp); err != nil {
		t.Fatalf("Init: %v", err)
	}
	t.Cleanup(func() {
		dropKafka(adm, tp)
		cl.Close()
	})
	return tp, brokers, adm
}

// dropKafka deletes a test's topics and consumer groups. Errors are ignored: a group that was
// never used doesn't exist, and the brokers drop anything left over after retention anyway.
func dropKafka(adm *kadm.Client, tp Topics) {
	ctx := context.Background()
	adm.DeleteTopics(ctx, tp.Committed(), tp.DLQ(), tp.Stats(), tp.DrillISR3())
	adm.DeleteGroups(ctx, tp.Groups()...)
}

// readAll returns every committed data record of topic, ordered by partition then offset.
func readAll(t *testing.T, brokers []string, adm *kadm.Client, topic string) []*kgo.Record {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	from, to, err := Bounds(ctx, adm, topic)
	if err != nil {
		t.Fatal(err)
	}
	var out []*kgo.Record
	if err := ReadTo(ctx, brokers, topic, from, to, func(r *kgo.Record) { out = append(out, r) }); err != nil {
		t.Fatalf("ReadTo %s: %v", topic, err)
	}
	slices.SortStableFunc(out, func(a, b *kgo.Record) int {
		if a.Partition != b.Partition {
			return int(a.Partition - b.Partition)
		}
		return int(a.Offset - b.Offset)
	})
	return out
}

// waitRecords polls readAll until topic holds at least n records (commit markers are written
// just after EndTransaction returns, so the last stable offset can trail for a moment).
func waitRecords(t *testing.T, brokers []string, adm *kadm.Client, topic string, n int) []*kgo.Record {
	t.Helper()
	var recs []*kgo.Record
	testenv.Eventually(t, 20*time.Second, fmt.Sprintf("%d records in %s", n, topic), func() bool {
		recs = readAll(t, brokers, adm, topic)
		return len(recs) >= n
	})
	return recs
}

// TestInitIsIdempotent: init twice is fine, and the topics match the spec's table.
func TestInitIsIdempotent(t *testing.T) {
	tp, _, adm := newTopics(t)
	ctx := context.Background()
	if err := Init(ctx, adm, tp); err != nil {
		t.Fatalf("second Init: %v", err)
	}
	want := map[string]int{tp.Committed(): 16, tp.DLQ(): 1, tp.Stats(): 16, tp.DrillISR3(): 1}
	details, err := adm.ListTopics(ctx, tp.Committed(), tp.DLQ(), tp.Stats(), tp.DrillISR3())
	if err != nil {
		t.Fatal(err)
	}
	for name, n := range want {
		d := details[name]
		if d.Err != nil || len(d.Partitions) != n {
			t.Fatalf("%s: %d partitions, err %v; want %d", name, len(d.Partitions), d.Err, n)
		}
		for _, p := range d.Partitions {
			if len(p.Replicas) != 3 {
				t.Fatalf("%s p%d has %d replicas, want 3", name, p.Partition, len(p.Replicas))
			}
		}
	}
	configs, err := adm.DescribeTopicConfigs(ctx, tp.Stats())
	if err != nil {
		t.Fatal(err)
	}
	rc, err := configs.On(tp.Stats(), nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range rc.Configs {
		if c.Key == "cleanup.policy" && (c.Value == nil || *c.Value != "compact") {
			t.Fatalf("conv.stats cleanup.policy = %v, want compact", c.Value)
		}
	}
}

// TestRecordLandsInConvPartition: produced through a plain client, Record's manual partition
// is honoured, and ReadTo reads it back.
func TestRecordLandsInConvPartition(t *testing.T) {
	tp, brokers, adm := newTopics(t)
	cl, err := kgo.NewClient(kgo.SeedBrokers(brokers...), kgo.RecordPartitioner(kgo.ManualPartitioner()))
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close()
	r, _ := Record(tp, proto.Message{ConvID: 21, Seq: 1, Body: "hi"})
	if err := cl.ProduceSync(context.Background(), r).FirstErr(); err != nil {
		t.Fatal(err)
	}
	recs := waitRecords(t, brokers, adm, tp.Committed(), 1)
	if recs[0].Partition != 5 {
		t.Fatalf("conv 21 landed in partition %d, want 21%%16 = 5", recs[0].Partition)
	}
}
