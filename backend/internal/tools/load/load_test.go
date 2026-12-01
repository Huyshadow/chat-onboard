package load

import (
	"context"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/cs/adapters/corehttp"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/cs/adapters/tcp"
	"github.com/huydang/backend/internal/testenv"
)

// startStack runs one core and one CS on loopback, like the CS tests, and returns the CS address.
func startStack(t *testing.T) string {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	st, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	rdb := testenv.Redis(t)
	seq := appchat.NewSequencer(postgres.NewMessages(st))
	leases := corewire.RedisLeases(rdb, "core-1", "http://unused", seq.Forget)
	leases.Tick(ctx)
	rt := corewire.New(corewire.Config{Node: "core-1", Addr: "http://unused", Store: st, Seq: seq,
		Leases: leases, Redis: rdb})
	mux := http.NewServeMux()
	mux.Handle("/", rt.Handler())
	dh := corewire.NewDifference(corewire.DifferenceConfig{Store: st, Redis: rdb})
	mux.Handle("/difference", dh) // the core's public mux: v5 catch-up is HTTP
	mux.Handle("/history", dh)
	core := httptest.NewServer(mux)
	t.Cleanup(core.Close)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go tcp.New(tcp.Config{Node: "cs-1", Core: corehttp.New(corehttp.Config{Cores: []string{core.URL}}), MediaURL: core.URL,
		Presence: csredis.NewPresence(rdb), Subscriber: csredis.NewSubscriber(rdb, "cs-1")}).Serve(ctx, ln)
	return ln.Addr().String()
}

// A healthy run at a rate the stack handles easily passes its step and accounts for every message:
// all ACKed, every delivery live, every ACKed message in the Log. If the bookkeeping were off by
// one anywhere (a send counted twice, a DELIVER attributed to the wrong step), these equalities break.
func TestRunAgainstRealStack(t *testing.T) {
	addr := startStack(t)
	rep, err := Run(context.Background(), Config{CS: []string{addr}, PG: testenv.PGURL(t), Users: 10, ConvSize: 2,
		Steps: []float64{40}, StepDur: 2 * time.Second, Drain: 10 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	s, c := rep.Steps[0], rep.Check
	if !s.Pass || s.Sent != 80 || s.Acked != 80 || s.Ack.N != 80 || s.Deliver.N != 80 {
		t.Fatalf("step: %+v", s)
	}
	if !c.OK || c.Acked != 80 || c.Owed != 80 || c.Live != 80 || c.Lost != 0 || c.LogRows != 80 || c.Unacked != 0 {
		t.Fatalf("check: %+v", c)
	}
	if rep.Knee != 40 {
		t.Fatalf("knee %v, want 40", rep.Knee)
	}
}

// A group conversation owes one delivery per OTHER member: 3 members, so every message is owed
// twice. Counting the sender as a recipient would report a third of the deliveries as lost.
func TestGroupOwesEveryOtherMember(t *testing.T) {
	addr := startStack(t)
	rep, err := Run(context.Background(), Config{CS: []string{addr}, PG: testenv.PGURL(t), Users: 9, ConvSize: 3,
		Steps: []float64{30}, StepDur: time.Second, Drain: 10 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if c := rep.Check; !c.OK || c.Owed != 2*c.Acked || c.Live != c.Owed {
		t.Fatalf("check: %+v", c)
	}
}

// The checker must be able to fail: a device that never received an ACKed message, and can't get
// it from SYNC either, is a lost message and the run is not OK. Without this, a checker that
// compared nothing would pass every run.
func TestCheckReportsALostMessage(t *testing.T) {
	r := &runner{cfg: Config{Users: 2, ConvSize: 2, PG: "postgres://nobody@127.0.0.1:1/none"}, seqs: map[int64]map[int64]int{}}
	r.devices = []*device{newDevice(r, 0), newDevice(r, 1)}
	r.seqs[r.convOf(0)] = map[int64]int{1: 0} // device 0 sent seq 1; device 1 never got it
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	c := r.check(ctx)
	if c.Lost != 1 || c.Live != 0 || c.OK {
		t.Fatalf("check: %+v, want 1 lost and not OK", c)
	}
}

// Percentiles are exact ranks: with samples 1..100ms, p50 is 50ms and p99 is 99ms. An off-by-one
// here shifts every p99 the report prints.
func TestSummaryPercentiles(t *testing.T) {
	var xs []time.Duration
	for i := 100; i >= 1; i-- {
		xs = append(xs, time.Duration(i)*time.Millisecond)
	}
	s := summarize(xs)
	if s.N != 100 || s.P50 != 50*time.Millisecond || s.P95 != 95*time.Millisecond || s.P99 != 99*time.Millisecond || s.Max != 100*time.Millisecond {
		t.Fatalf("%+v", s)
	}
	if summarize(nil) != (Summary{}) {
		t.Fatal("empty summary should be zero")
	}
}

// Each SLO reason fails a step on its own; a step inside every limit passes.
func TestVerdict(t *testing.T) {
	cfg := Config{}.withDefaults()
	ok := StepReport{Sent: 1000, Ack: Summary{P99: 100 * time.Millisecond}, Deliver: Summary{P99: 200 * time.Millisecond}}
	if pass, why := verdict(cfg, ok, 0); !pass {
		t.Fatalf("healthy step failed: %s", why)
	}
	cases := map[string]func(*StepReport) int64{
		"slow ack":     func(s *StepReport) int64 { s.Ack.P99 = time.Second; return 0 },
		"slow deliver": func(s *StepReport) int64 { s.Deliver.P99 = 2 * time.Second; return 0 },
		"errors":       func(s *StepReport) int64 { return 11 },
		"dropped":      func(s *StepReport) int64 { s.Dropped = 11; return 0 },
		"backlog":      func(s *StepReport) int64 { s.Backlog = 11; return 0 },
	}
	for name, spoil := range cases {
		s := ok
		errs := spoil(&s)
		if pass, _ := verdict(cfg, s, errs); pass {
			t.Errorf("%s: step passed", name)
		}
	}
}
