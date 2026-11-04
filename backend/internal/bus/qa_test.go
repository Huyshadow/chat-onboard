package bus

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/huydang/backend/internal/testenv"
)

// TestPingTellsBrokerUpFromDown: the core's /readyz in kafka mode trusts Ping. If it returned nil
// with no broker (or an error with a live one), a core would take traffic it cannot publish.
func TestPingTellsBrokerUpFromDown(t *testing.T) {
	brokers := testenv.Kafka(t)
	up, err := NewDelivery(brokers, Topics{Prefix: "ping."}, &fakeFan{}, &fakeMembers{})
	if err != nil {
		t.Fatal(err)
	}
	defer up.cl.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := up.Ping(ctx); err != nil {
		t.Fatalf("Ping with a live broker: %v", err)
	}

	down, err := NewDelivery([]string{"127.0.0.1:1"}, Topics{Prefix: "ping."}, &fakeFan{}, &fakeMembers{})
	if err != nil {
		t.Fatal(err)
	}
	defer down.cl.Close()
	short, cancel2 := context.WithTimeout(context.Background(), time.Second)
	defer cancel2()
	if err := down.Ping(short); err == nil {
		t.Fatal("Ping with no broker returned nil")
	}
}

// TestLostStopsWorkersWithoutCommitting: when the group loses a partition (session timeout) it
// already belongs to another core, so lost must stop that worker and forget it, and must leave
// the other partitions' workers running.
func TestLostStopsWorkersWithoutCommitting(t *testing.T) {
	tp := Topics{Prefix: "lost."}
	d, err := NewDelivery([]string{"127.0.0.1:1"}, tp, &fakeFan{}, &fakeMembers{})
	if err != nil {
		t.Fatal(err)
	}
	defer d.cl.Close()
	d.assigned(context.Background(), d.cl, map[string][]int32{tp.Committed(): {1, 2}})
	if d.worker(1) == nil || d.worker(2) == nil {
		t.Fatal("assigned did not start both workers")
	}
	w1 := d.worker(1)
	d.lost(context.Background(), d.cl, map[string][]int32{tp.Committed(): {1}, "other.topic": {2}})
	if d.worker(1) != nil {
		t.Fatal("lost left partition 1's worker registered")
	}
	select {
	case <-w1.done:
	default:
		t.Fatal("lost returned before partition 1's worker stopped")
	}
	if d.worker(2) == nil {
		t.Fatal("lost stopped partition 2, which was not lost")
	}
	d.stopAll()
}

// TestSleepCtxReturnsEarlyOnCancel: backoff sleeps in the pump must not hold shutdown for the
// whole backoff; a cancelled ctx ends the wait at once, and an open one waits the duration.
func TestSleepCtxReturnsEarlyOnCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	start := time.Now()
	sleepCtx(ctx, time.Minute)
	if time.Since(start) > 5*time.Second {
		t.Fatal("sleepCtx ignored the cancelled ctx")
	}
	start = time.Now()
	sleepCtx(context.Background(), 50*time.Millisecond)
	if time.Since(start) < 50*time.Millisecond {
		t.Fatal("sleepCtx returned before its duration")
	}
}

// TestPumpsRunDeliversThenStopsAll: Run is the loop cmd/zalo starts. It must start a pump for an
// owned partition (a row reaches the producer and leaves the outbox), pick up a partition
// acquired later, and on cancel close every producer before returning, or a core would exit
// leaving a transactional producer open and fence its successor.
func TestPumpsRunDeliversThenStopsAll(t *testing.T) {
	own := &fakeOwnership{epoch: map[int]int64{1: 5}}
	out := &fakeOutbox{}
	out.add(m(1, 1))
	prods := &producers{}
	mgr := NewPumps(own, out, prods.new)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); mgr.Run(ctx) }()
	defer func() { cancel(); <-done }()

	testenv.Eventually(t, 20*time.Second, "owned partition 1's row to be published and deleted", func() bool { return out.left() == 0 })
	own.set(2, 7)
	testenv.Eventually(t, 20*time.Second, "a later-acquired partition 2 to get a pump", func() bool { return fmt.Sprint(mgr.Running()) == "[1 2]" })

	cancel()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("Run did not return after cancel")
	}
	if len(mgr.Running()) != 0 {
		t.Fatalf("pumps still running after Run returned: %v", mgr.Running())
	}
	for i, p := range prods.made {
		if !p.isClosed() {
			t.Fatalf("producer %d left open", i)
		}
	}
}

// TestNotCaughtUpErrorNamesPartitionsInOrder: an operator reading a failed replay must see every
// unfinished partition, lowest first, with the offset it was supposed to reach.
func TestNotCaughtUpErrorNamesPartitionsInOrder(t *testing.T) {
	err := &NotCaughtUpError{Topic: "msg.committed", Open: map[int32]int64{7: 90, 2: 15}}
	msg := err.Error()
	want := "p2 (up to offset 15), p7 (up to offset 90)"
	if !strings.Contains(msg, want) || !strings.HasPrefix(msg, "msg.committed: not caught up on ") {
		t.Fatalf("Error() = %q, want it to contain %q", msg, want)
	}
}

// TestPoisonErrorCarriesReason: the DLQ header and the log line are built from Error(); a
// message that loses the reason leaves an operator unable to tell why a record was parked.
func TestPoisonErrorCarriesReason(t *testing.T) {
	var err error = &PoisonError{Reason: "bad key length 3"}
	if got := err.Error(); got != "poison record: bad key length 3" {
		t.Fatalf("Error() = %q", got)
	}
}
