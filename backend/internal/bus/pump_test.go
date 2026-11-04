package bus

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/testenv"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/twmb/franz-go/pkg/kerr"
)

var errBoom = errors.New("broker unreachable")

// m is a message of conv with seq.
func m(conv, seq int64) proto.Message { return proto.Message{ConvID: conv, Seq: seq, Body: "x"} }

// seqsOf renders a batch as "conv#seq" for readable failures.
func seqsOf(msgs []proto.Message) string {
	parts := make([]string, len(msgs))
	for i, x := range msgs {
		parts[i] = fmt.Sprintf("%d#%d", x.ConvID, x.Seq)
	}
	return strings.Join(parts, " ")
}

// TestPumpPublishesPartitionInOrder (D9, D13): one batch with only partition 1's rows, in
// (conv, seq) order; published rows are deleted, other partitions are untouched.
func TestPumpPublishesPartitionInOrder(t *testing.T) {
	out := &fakeOutbox{}
	out.add(m(1, 2), m(17, 1), m(2, 1), m(1, 1))
	prod := &fakeProducer{}
	n, err := NewPump(1, out, prod).Once(context.Background())
	if err != nil || n != 3 {
		t.Fatalf("Once = %d, %v; want 3", n, err)
	}
	if got := seqsOf(prod.published()[0]); got != "1#1 1#2 17#1" {
		t.Fatalf("batch = %s, want 1#1 1#2 17#1", got)
	}
	if out.left() != 1 {
		t.Fatalf("%d rows left, want only conv 2's", out.left())
	}
}

// TestPumpKeepsRowsWhenPublishFails (D15): a failed transaction deletes nothing, and the next
// attempt publishes the same rows in the same order. Nothing is skipped.
func TestPumpKeepsRowsWhenPublishFails(t *testing.T) {
	out := &fakeOutbox{}
	out.add(m(1, 1), m(1, 2), m(17, 1))
	prod := &fakeProducer{fail: []error{errBoom}}
	pump := NewPump(1, out, prod)
	if _, err := pump.Once(context.Background()); !errors.Is(err, errBoom) {
		t.Fatalf("Once err = %v, want errBoom", err)
	}
	if out.left() != 3 || len(prod.published()) != 0 {
		t.Fatalf("after failure: %d rows left, %d batches; want 3, 0", out.left(), len(prod.published()))
	}
	if _, err := pump.Once(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := seqsOf(prod.published()[0]); got != "1#1 1#2 17#1" {
		t.Fatalf("retry batch = %s", got)
	}
}

// TestPumpRunRetriesWithBackoff (D15): Run sleeps 1s, 2s between failures, then succeeds.
func TestPumpRunRetriesWithBackoff(t *testing.T) {
	out := &fakeOutbox{}
	out.add(m(1, 1))
	prod := &fakeProducer{fail: []error{errBoom, errBoom}}
	pump := NewPump(1, out, prod)
	var mu sync.Mutex
	var slept []time.Duration
	pump.Sleep = func(_ context.Context, d time.Duration) { mu.Lock(); slept = append(slept, d); mu.Unlock() }
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); pump.Run(ctx) }()
	testenv.Eventually(t, 20*time.Second, "the row published after two failures", func() bool { return out.left() == 0 })
	cancel()
	<-done
	mu.Lock()
	defer mu.Unlock()
	if fmt.Sprint(slept) != "[1s 2s]" {
		t.Fatalf("slept %v, want [1s 2s]", slept)
	}
}

// TestPumpCrashAfterPublishLeavesRows (D14): AfterPublish failing models a crash between the
// Kafka commit and the DELETE. The rows stay, so the next run publishes them again.
func TestPumpCrashAfterPublishLeavesRows(t *testing.T) {
	out := &fakeOutbox{}
	out.add(m(1, 1))
	prod := &fakeProducer{}
	pump := NewPump(1, out, prod)
	errChaos := errors.New("chaos")
	pump.AfterPublish = func() error { return errChaos }
	if _, err := pump.Once(context.Background()); !errors.Is(err, errChaos) {
		t.Fatalf("err = %v", err)
	}
	pump.AfterPublish = nil
	pump.Once(context.Background())
	if len(prod.published()) != 2 || out.left() != 0 {
		t.Fatalf("batches %d, left %d; want the row published twice then deleted", len(prod.published()), out.left())
	}
}

// TestPumpDeletesAfterShutdownStarts: a shutdown that lands between the Kafka commit and the
// DELETE must not skip the DELETE, or the next owner republishes rows Kafka already has.
func TestPumpDeletesAfterShutdownStarts(t *testing.T) {
	out := &fakeOutbox{}
	out.add(m(1, 1))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	pump := NewPump(1, out, &fakeProducer{})
	pump.AfterPublish = func() error { cancel(); return nil }
	if n, err := pump.Once(ctx); err != nil || n != 1 || out.left() != 0 {
		t.Fatalf("Once = %d, %v with %d rows left; want 1, nil, 0", n, err, out.left())
	}
}

// TestPumpRunQuietOnShutdown: an error caused by the shutdown itself is not a publish failure,
// so Run returns without the "publish failed, retrying" warning.
func TestPumpRunQuietOnShutdown(t *testing.T) {
	var logs bytes.Buffer
	defer slog.SetDefault(slog.Default())
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	out := &fakeOutbox{}
	out.add(m(1, 1))
	ctx, cancel := context.WithCancel(context.Background())
	pump := NewPump(1, out, &fakeProducer{})
	pump.AfterPublish = func() error { cancel(); return context.Canceled }
	if err := pump.Run(ctx); err != nil {
		t.Fatalf("Run = %v, want nil on shutdown", err)
	}
	if strings.Contains(logs.String(), "publish failed") {
		t.Fatalf("Run logged a publish failure on shutdown: %s", logs.String())
	}
}

// TestPumpStopsWhenFenced (D12): a fenced producer can never publish again; Run returns the
// error so the manager can decide what to do.
func TestPumpStopsWhenFenced(t *testing.T) {
	out := &fakeOutbox{}
	out.add(m(1, 1))
	pump := NewPump(1, out, &fakeProducer{failAlways: kerr.ProducerFenced})
	pump.Sleep = func(context.Context, time.Duration) {}
	if err := pump.Run(context.Background()); !IsFenced(err) {
		t.Fatalf("Run = %v, want a fenced error", err)
	}
}

// TestBackoff: 1s doubling, capped at 30s.
func TestBackoff(t *testing.T) {
	want := map[int]time.Duration{1: time.Second, 2: 2 * time.Second, 3: 4 * time.Second, 6: 30 * time.Second, 50: 30 * time.Second}
	for attempt, d := range want {
		if got := Backoff(attempt); got != d {
			t.Errorf("Backoff(%d) = %v, want %v", attempt, got, d)
		}
	}
}

// TestHint (Review Focus 2): errors a person can fix come with the command that fixes them.
func TestHint(t *testing.T) {
	if h := Hint(fmt.Errorf("produce: %w", kerr.UnknownTopicOrPartition)); !strings.Contains(h, "zalo kafka init") {
		t.Fatalf("hint for a missing topic = %q", h)
	}
	if h := Hint(kerr.NotEnoughReplicas); !strings.Contains(h, "broker") {
		t.Fatalf("hint for NOT_ENOUGH_REPLICAS = %q", h)
	}
	if h := Hint(errBoom); h != "" {
		t.Fatalf("unknown error got hint %q", h)
	}
}
