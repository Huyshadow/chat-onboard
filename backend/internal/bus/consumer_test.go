package bus

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/testenv"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/twmb/franz-go/pkg/kgo"
)

// startDelivery runs a Delivery until the returned stop is called (or the test ends).
func startDelivery(t *testing.T, brokers []string, tp Topics, fan Deliverer, members MemberLister) (stop func()) {
	t.Helper()
	d, err := NewDelivery(brokers, tp, fan, members)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); d.Run(ctx) }()
	stopped := false
	stop = func() {
		if !stopped {
			stopped = true
			cancel()
			<-done
		}
	}
	t.Cleanup(stop)
	return stop
}

// publish writes msgs straight to msg.committed with a plain producer (no pump needed here).
func publish(t *testing.T, brokers []string, tp Topics, msgs ...proto.Message) {
	t.Helper()
	cl, err := kgo.NewClient(kgo.SeedBrokers(brokers...), kgo.RecordPartitioner(kgo.ManualPartitioner()))
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close()
	for _, msg := range msgs {
		r, _ := Record(tp, msg)
		if err := cl.ProduceSync(context.Background(), r).FirstErr(); err != nil {
			t.Fatal(err)
		}
	}
}

// everyone returns a fakeMembers where conv 1..16 have members (17 has none).
func everyone() *fakeMembers {
	f := &fakeMembers{}
	for c := int64(1); c <= 16; c++ {
		f.set(c, "alice", "bob")
	}
	return f
}

// TestDeliveryConsumesInOrder (D18): records of a conversation reach Deliver in seq order.
func TestDeliveryConsumesInOrder(t *testing.T) {
	tp, brokers, _ := newTopics(t)
	fan := &fakeFan{}
	startDelivery(t, brokers, tp, fan, everyone())
	publish(t, brokers, tp, m(1, 1), m(1, 2), m(1, 3), m(1, 4), m(1, 5))
	testenv.Eventually(t, 20*time.Second, "conv 1 seq 1..5 in order", func() bool { return fmt.Sprint(fan.seqs(1)) == "[1 2 3 4 5]" })
}

// TestPoisonToDLQAndRedrive (D22, drill 7): conv 17 has no members, so its record is parked in
// the DLQ with the four headers, and conv 1 (same partition) keeps flowing. After conv 17 gets
// a member, redrive delivers it.
func TestPoisonToDLQAndRedrive(t *testing.T) {
	tp, brokers, adm := newTopics(t)
	fan := &fakeFan{}
	members := everyone()
	startDelivery(t, brokers, tp, fan, members)
	publish(t, brokers, tp, proto.Message{ConvID: 17, Seq: 1, Body: "poison"}, m(1, 1))
	testenv.Eventually(t, 20*time.Second, "conv 1 delivered behind the poison record", func() bool { return slices.Equal(fan.seqs(1), []int64{1}) })
	dead := waitRecords(t, brokers, adm, tp.DLQ(), 1)[0]
	if !strings.Contains(Header(dead, HeaderError), "no members") || Header(dead, HeaderSrcPartition) != "1" ||
		Header(dead, HeaderSrcOffset) != "0" || Header(dead, HeaderAttempts) != "1" {
		t.Fatalf("DLQ headers = %+v", dead.Headers)
	}
	members.set(17, "bob")
	n, err := Redrive(context.Background(), brokers, tp)
	if err != nil || n != 1 {
		t.Fatalf("Redrive = %d, %v; want 1", n, err)
	}
	testenv.Eventually(t, 20*time.Second, "the redriven record delivered", func() bool { return slices.Equal(fan.seqs(17), []int64{1}) })
	if n, err := Redrive(context.Background(), brokers, tp); err != nil || n != 0 {
		t.Fatalf("second Redrive = %d, %v; want 0 (each DLQ record is redriven once)", n, err)
	}
}

// TestGracefulStopCommitsOffsets (Review Focus 5): a stopped consumer commits what it
// delivered, so its successor starts after it instead of redelivering the backlog.
func TestGracefulStopCommitsOffsets(t *testing.T) {
	tp, brokers, _ := newTopics(t)
	first := &fakeFan{}
	stop := startDelivery(t, brokers, tp, first, everyone())
	publish(t, brokers, tp, m(1, 1), m(1, 2), m(1, 3))
	testenv.Eventually(t, 20*time.Second, "first consumer delivers 1..3", func() bool { return fmt.Sprint(first.seqs(1)) == "[1 2 3]" })
	stop()
	second := &fakeFan{}
	startDelivery(t, brokers, tp, second, everyone())
	publish(t, brokers, tp, m(1, 4))
	testenv.Eventually(t, 20*time.Second, "second consumer delivers only seq 4", func() bool { return fmt.Sprint(second.seqs(1)) == "[4]" })
}

// TestRebalanceKeepsDelivering (D18, drill 6): two consumers share the partitions; when one
// stops, the other takes its partitions and nothing is lost.
func TestRebalanceKeepsDelivering(t *testing.T) {
	tp, brokers, _ := newTopics(t)
	fan := &fakeFan{}
	stopA := startDelivery(t, brokers, tp, fan, everyone())
	startDelivery(t, brokers, tp, fan, everyone())
	var round1, round2 []proto.Message
	for c := int64(1); c <= 16; c++ {
		round1 = append(round1, m(c, 1))
		round2 = append(round2, m(c, 2))
	}
	publish(t, brokers, tp, round1...)
	testenv.Eventually(t, 20*time.Second, "round 1 delivered", func() bool { return allHave(fan, 1) })
	stopA()
	publish(t, brokers, tp, round2...)
	testenv.Eventually(t, 20*time.Second, "round 2 delivered by the survivor", func() bool { return allHave(fan, 2) })
}

// allHave reports whether conv 1..16 each had seq delivered.
func allHave(fan *fakeFan, seq int64) bool {
	for c := int64(1); c <= 16; c++ {
		if !slices.Contains(fan.seqs(c), seq) {
			return false
		}
	}
	return true
}

// TestNewDeliveryWithoutBrokers (Review Focus 1): no reachable broker is not a startup error,
// and Run still returns promptly when ctx ends.
func TestNewDeliveryWithoutBrokers(t *testing.T) {
	d, err := NewDelivery([]string{"127.0.0.1:1"}, Topics{Prefix: "none."}, &fakeFan{}, &fakeMembers{})
	if err != nil {
		t.Fatalf("NewDelivery = %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	done := make(chan struct{})
	go func() { d.Run(ctx); close(done) }()
	select {
	case <-done:
	case <-time.After(15 * time.Second):
		t.Fatal("Run did not return after ctx ended")
	}
}
