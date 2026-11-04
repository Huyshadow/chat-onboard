package router

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/bus"
	"github.com/huydang/backend/internal/fanout"
	"github.com/huydang/backend/internal/inbox"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/sequencer"
	"github.com/huydang/backend/internal/testenv"
	"github.com/redis/go-redis/v9"
	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kgo"
)

// recordingWaker remembers which partitions were woken.
type recordingWaker struct {
	mu sync.Mutex
	ps []int
}

// Wake records p.
func (w *recordingWaker) Wake(p int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.ps = append(w.ps, p)
}

// TestKafkaModeSkipsFastPath (D16): with a Bus set, a SEND wakes the pump for its partition
// and does NOT fan out itself; the outbox row stays for the pump.
func TestKafkaModeSkipsFastPath(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	waker := &recordingWaker{}
	var h http.Handler
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { h.ServeHTTP(w, r) }))
	ib := inbox.New(e.rdb)
	seq := sequencer.New(e.st)
	rt := New(Config{Node: "core-1", Addr: srv.URL, Store: e.st, Seq: seq,
		Leases: sequencer.NewLeases(e.rdb, "core-1", srv.URL, seq.Forget),
		Fanout: fanout.New(e.st, e.reg, ib, e.rdb), Inbox: ib, Bus: waker})
	h = rt.Handler()
	t.Cleanup(func() { srv.Close(); rt.Wait() })
	must(t, e.reg.Register(ctx, "bob", "pc", "cs-9"))
	sub := subscribe(t, e, "cs-9")
	if code := post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "k-1", Body: "hi"}, nil); code != http.StatusOK {
		t.Fatalf("send = %d", code)
	}
	select {
	case msg := <-sub.Channel():
		t.Fatalf("kafka mode fanned out directly: %s", msg.Payload)
	case <-time.After(300 * time.Millisecond):
	}
	waker.mu.Lock()
	defer waker.mu.Unlock()
	if fmt.Sprint(waker.ps) != "[1]" {
		t.Fatalf("woken partitions %v, want [1]", waker.ps)
	}
	if rows, _ := e.st.OutboxPartition(ctx, 1, 10); len(rows) != 1 {
		t.Fatalf("outbox rows = %d, want 1 (the pump's job)", len(rows))
	}
}

// kafkaTopics creates this test's topics under a random prefix and deletes them afterwards.
func kafkaTopics(t *testing.T, brokers []string) bus.Topics {
	t.Helper()
	cl, err := kgo.NewClient(kgo.SeedBrokers(brokers...))
	if err != nil {
		t.Fatal(err)
	}
	adm := kadm.NewClient(cl)
	tp := bus.Topics{Prefix: fmt.Sprintf("test.%d.", rand.Int64())}
	must(t, bus.Init(context.Background(), adm, tp))
	t.Cleanup(func() {
		// Groups too, so they don't pile up on the demo cluster; errors mean "nothing to delete".
		adm.DeleteTopics(context.Background(), tp.Committed(), tp.DLQ(), tp.Stats(), tp.DrillISR3())
		adm.DeleteGroups(context.Background(), tp.Groups()...)
		cl.Close()
	})
	return tp
}

// startKafkaCore runs a full kafka-mode core: router + leases + pumps + delivery consumer.
func (e *env) startKafkaCore(t *testing.T, brokers []string, tp bus.Topics, afterPublish func() error) *httptest.Server {
	t.Helper()
	var h http.Handler
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { h.ServeHTTP(w, r) }))
	ib := inbox.New(e.rdb)
	seq := sequencer.New(e.st)
	leases := sequencer.NewLeases(e.rdb, "core-1", srv.URL, seq.Forget)
	fan := fanout.New(e.st, e.reg, ib, e.rdb)
	pumps := bus.NewPumps(leases, e.st, func(p int) (bus.Producer, error) { return bus.NewKafkaProducer(brokers, tp, p) })
	pumps.AfterPublish = afterPublish
	rt := New(Config{Node: "core-1", Addr: srv.URL, Store: e.st, Seq: seq, Leases: leases, Fanout: fan, Inbox: ib, Bus: pumps})
	h = rt.Handler()
	delivery, err := bus.NewDelivery(brokers, tp, fan, e.st)
	must(t, err)
	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	wg.Go(func() { leases.Run(ctx) })
	wg.Go(func() { pumps.Run(ctx) })
	wg.Go(func() { delivery.Run(ctx) })
	t.Cleanup(func() { cancel(); wg.Wait(); srv.Close(); rt.Wait() })
	return srv
}

// envelopes collects message envelopes from sub for d.
func envelopes(t *testing.T, sub *redis.PubSub, d time.Duration) []fanout.Envelope {
	t.Helper()
	var out []fanout.Envelope
	deadline := time.After(d)
	for {
		select {
		case msg := <-sub.Channel():
			var env fanout.Envelope
			must(t, json.Unmarshal([]byte(msg.Payload), &env))
			if env.Receipt == nil {
				out = append(out, env)
			}
		case <-deadline:
			return out
		}
	}
}

// waitEnvelope returns the first message envelope with seq, or fails after 20s.
func waitEnvelope(t *testing.T, sub *redis.PubSub, seq int64) fanout.Envelope {
	t.Helper()
	deadline := time.After(20 * time.Second)
	for {
		select {
		case msg := <-sub.Channel():
			var env fanout.Envelope
			must(t, json.Unmarshal([]byte(msg.Payload), &env))
			if env.Receipt == nil && env.Msg.Seq == seq {
				return env
			}
		case <-deadline:
			t.Fatalf("no envelope for seq %d", seq)
		}
	}
}

// TestKafkaModeDelivers (D16, D18): SEND → outbox → pump → Kafka → zalo-delivery → bob's CS
// channel, and the outbox row is gone afterwards.
func TestKafkaModeDelivers(t *testing.T) {
	brokers := testenv.Kafka(t)
	ctx := context.Background()
	e := newEnv(t)
	srv := e.startKafkaCore(t, brokers, kafkaTopics(t, brokers), nil)
	must(t, e.reg.Register(ctx, "bob", "pc", "cs-9"))
	sub := subscribe(t, e, "cs-9")
	var ack proto.AckMsg
	if code := post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "kd-1", Body: "via kafka"}, &ack); code != http.StatusOK {
		t.Fatalf("send = %d", code)
	}
	if env := waitEnvelope(t, sub, ack.Seq); env.Msg.Body != "via kafka" {
		t.Fatalf("envelope = %+v", env)
	}
	testenv.Eventually(t, 10*time.Second, "the pump to delete the outbox row", func() bool {
		rows, err := e.st.OutboxPartition(ctx, 1, 10)
		return err == nil && len(rows) == 0
	})
}

// TestKafkaModeDuplicateDeliveredOnce (D14, D20, drill 4): the pump "crashes" after its first
// Kafka commit, so the record is published twice; bob still gets ONE envelope.
func TestKafkaModeDuplicateDeliveredOnce(t *testing.T) {
	brokers := testenv.Kafka(t)
	ctx := context.Background()
	e := newEnv(t)
	var mu sync.Mutex
	publishes := 0
	afterPublish := func() error {
		mu.Lock()
		defer mu.Unlock()
		publishes++
		if publishes == 1 {
			return fmt.Errorf("chaos: crash after publish")
		}
		return nil
	}
	srv := e.startKafkaCore(t, brokers, kafkaTopics(t, brokers), afterPublish)
	must(t, e.reg.Register(ctx, "bob", "pc", "cs-9"))
	sub := subscribe(t, e, "cs-9")
	var ack proto.AckMsg
	post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "dup-1", Body: "once"}, &ack)
	waitEnvelope(t, sub, ack.Seq)
	if extra := envelopes(t, sub, 3*time.Second); len(extra) != 0 {
		t.Fatalf("got %d extra envelopes; the republished record was delivered again", len(extra))
	}
	mu.Lock()
	defer mu.Unlock()
	if publishes < 2 {
		t.Fatalf("published %d times, want 2 (the crash must cause a republish)", publishes)
	}
}

// TestKafkaModeRecallFlows (Review Focus 4): a recall travels through Kafka like any message
// and reaches bob as kind "recall" with its ref_seq.
func TestKafkaModeRecallFlows(t *testing.T) {
	brokers := testenv.Kafka(t)
	ctx := context.Background()
	e := newEnv(t)
	srv := e.startKafkaCore(t, brokers, kafkaTopics(t, brokers), nil)
	must(t, e.reg.Register(ctx, "bob", "pc", "cs-9"))
	sub := subscribe(t, e, "cs-9")
	var sent, recalled proto.AckMsg
	post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "r-1", Body: "oops"}, &sent)
	waitEnvelope(t, sub, sent.Seq)
	if code := post(t, srv.URL, "/send", "alice", "phone", recallOf("r-2", sent.Seq), &recalled); code != http.StatusOK {
		t.Fatalf("recall = %d", code)
	}
	env := waitEnvelope(t, sub, recalled.Seq)
	if env.Msg.Kind != proto.KindRecall || env.Msg.RefSeq != sent.Seq {
		t.Fatalf("recall envelope = %+v", env.Msg)
	}
}
