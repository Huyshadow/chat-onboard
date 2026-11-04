package bus

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/testenv"

	"github.com/twmb/franz-go/pkg/kerr"
)

// fakeOwnership is a lease table tests can change.
type fakeOwnership struct {
	mu    sync.Mutex
	epoch map[int]int64
}

// Epoch reports whether p is owned and with which epoch.
func (f *fakeOwnership) Epoch(p int) (int64, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	e, ok := f.epoch[p]
	return e, ok
}

// set changes ownership: epoch 0 means "not owned".
func (f *fakeOwnership) set(p int, epoch int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if epoch == 0 {
		delete(f.epoch, p)
		return
	}
	f.epoch[p] = epoch
}

// producers is a NewProducer that hands out fakeProducers and remembers them.
type producers struct {
	mu      sync.Mutex
	made    []*fakeProducer
	failNew error // returned once by the next call
	publish error // every new producer fails Publish with this
}

// new implements NewProducer.
func (f *producers) new(int) (Producer, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if err := f.failNew; err != nil {
		f.failNew = nil
		return nil, err
	}
	p := &fakeProducer{failAlways: f.publish}
	f.made = append(f.made, p)
	return p, nil
}

// count returns how many producers were made.
func (f *producers) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.made)
}

// newManager builds a Pumps over fakes and stops all pumps after the test.
func newManager(t *testing.T, own *fakeOwnership, out *fakeOutbox, prods *producers) (*Pumps, context.Context) {
	t.Helper()
	mgr := NewPumps(own, out, prods.new)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() { cancel(); mgr.stopAll() })
	return mgr, ctx
}

// TestPumpsFollowOwnership (D8): a pump per owned partition; losing one stops its pump and
// closes its producer.
func TestPumpsFollowOwnership(t *testing.T) {
	own := &fakeOwnership{epoch: map[int]int64{1: 5, 2: 5}}
	prods := &producers{}
	mgr, ctx := newManager(t, own, &fakeOutbox{}, prods)
	mgr.Tick(ctx)
	if got := fmt.Sprint(mgr.Running()); got != "[1 2]" {
		t.Fatalf("running %s, want [1 2]", got)
	}
	own.set(2, 0)
	mgr.Tick(ctx)
	if got := fmt.Sprint(mgr.Running()); got != "[1]" {
		t.Fatalf("running %s after losing 2, want [1]", got)
	}
	testenv.Eventually(t, 20*time.Second, "partition 2's producer closed", func() bool { return prods.made[1].isClosed() })
}

// TestPumpsRestartOnNewEpoch: lost and re-acquired between ticks (new epoch) → a fresh producer.
func TestPumpsRestartOnNewEpoch(t *testing.T) {
	own := &fakeOwnership{epoch: map[int]int64{1: 5}}
	prods := &producers{}
	mgr, ctx := newManager(t, own, &fakeOutbox{}, prods)
	mgr.Tick(ctx)
	own.set(1, 6)
	mgr.Tick(ctx)
	if prods.count() != 2 || !prods.made[0].isClosed() {
		t.Fatalf("made %d producers, first closed %v; want 2, true", prods.count(), prods.made[0].isClosed())
	}
}

// TestFencedPumpWaitsForNewEpoch: a fenced pump is not restarted under the same epoch, or two
// cores would fence each other back and forth until the zombie notices its lease is gone.
func TestFencedPumpWaitsForNewEpoch(t *testing.T) {
	own := &fakeOwnership{epoch: map[int]int64{1: 5}}
	out := &fakeOutbox{}
	out.add(m(1, 1))
	prods := &producers{publish: kerr.ProducerFenced}
	mgr, ctx := newManager(t, own, out, prods)
	mgr.Tick(ctx)
	testenv.Eventually(t, 20*time.Second, "the fenced pump to stop", func() bool { return mgr.finished(1) })
	mgr.Tick(ctx)
	if prods.count() != 1 {
		t.Fatalf("restarted under the fenced epoch: %d producers", prods.count())
	}
	own.set(1, 6)
	mgr.Tick(ctx)
	if prods.count() != 2 {
		t.Fatalf("not restarted after a new epoch: %d producers", prods.count())
	}
}

// TestProducerErrorRetriedNextTick (Review Focus 1): if a producer can't be made (Kafka
// down), the partition is simply tried again on the next tick.
func TestProducerErrorRetriedNextTick(t *testing.T) {
	own := &fakeOwnership{epoch: map[int]int64{1: 5}}
	prods := &producers{failNew: errors.New("no brokers")}
	mgr, ctx := newManager(t, own, &fakeOutbox{}, prods)
	mgr.Tick(ctx)
	if len(mgr.Running()) != 0 {
		t.Fatal("a pump runs without a producer")
	}
	mgr.Tick(ctx)
	if fmt.Sprint(mgr.Running()) != "[1]" {
		t.Fatalf("running %v after the retry, want [1]", mgr.Running())
	}
}

// TestWakeReachesPump (D11): Wake publishes a new row well before the 1s poll.
func TestWakeReachesPump(t *testing.T) {
	own := &fakeOwnership{epoch: map[int]int64{1: 5}}
	out := &fakeOutbox{}
	prods := &producers{}
	mgr, ctx := newManager(t, own, out, prods)
	mgr.Tick(ctx)
	testenv.Eventually(t, 20*time.Second, "the pump's first, empty read", func() bool { return out.reads() >= 1 })
	out.add(m(1, 1))
	start := time.Now()
	mgr.Wake(1)
	testenv.Eventually(t, 20*time.Second, "the woken pump to publish", func() bool { return out.left() == 0 })
	if waited := time.Since(start); waited > 500*time.Millisecond {
		t.Fatalf("publish took %v after Wake; the wake was ignored", waited)
	}
}

// TestFencedPumpRetriesAfterCooldown: a healthy owner fenced by a zombie must not stall forever
// under the same epoch; after FencedRetryAfter it gets a fresh pump.
func TestFencedPumpRetriesAfterCooldown(t *testing.T) {
	own := &fakeOwnership{epoch: map[int]int64{1: 5}}
	out := &fakeOutbox{}
	out.add(m(1, 1))
	prods := &producers{publish: kerr.ProducerFenced}
	mgr, ctx := newManager(t, own, out, prods)
	mgr.FencedRetryAfter = 100 * time.Millisecond
	mgr.Tick(ctx)
	testenv.Eventually(t, 20*time.Second, "the fenced pump to stop", func() bool { return mgr.finished(1) })
	mgr.Tick(ctx)
	if prods.count() != 1 {
		t.Fatalf("restarted before the cool-down: %d producers", prods.count())
	}
	// Tick until the restart happens instead of sleeping a fixed 150ms: under -race a slow tick
	// could land just before the cool-down ends and fail for no reason.
	testenv.Eventually(t, 5*time.Second, "a restart after the cool-down", func() bool {
		mgr.Tick(ctx)
		return prods.count() == 2
	})
}

// TestStoppedPumpRestartsNextTick: a pump that returned for a reason other than fencing is
// replaced on the next tick.
func TestStoppedPumpRestartsNextTick(t *testing.T) {
	own := &fakeOwnership{epoch: map[int]int64{1: 5}}
	prods := &producers{}
	mgr, ctx := newManager(t, own, &fakeOutbox{}, prods)
	mgr.Tick(ctx)
	mgr.get(1).cancel()
	testenv.Eventually(t, 20*time.Second, "the pump to stop", func() bool { return mgr.finished(1) })
	mgr.Tick(ctx)
	if prods.count() != 2 || fmt.Sprint(mgr.Running()) != "[1]" {
		t.Fatalf("made %d producers, running %v; want 2, [1]", prods.count(), mgr.Running())
	}
}
