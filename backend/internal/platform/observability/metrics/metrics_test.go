package metrics

import (
	"encoding/json"
	"expvar"
	"testing"
	"time"
)

// TestRuntimeGauge (ZL-M7 A5, handbook ch04): /debug/vars must answer "how many goroutines, what
// memory limit does the runtime enforce, how long was the last GC pause" without a profiler.
// A goroutine leak or a missing GOMEMLIMIT in a container is a slope on these numbers.
func TestRuntimeGauge(t *testing.T) {
	v := expvar.Get("runtime")
	if v == nil {
		t.Fatal("no runtime var on /debug/vars")
	}
	var got map[string]any
	if err := json.Unmarshal([]byte(v.String()), &got); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"goroutines", "gomaxprocs", "gomemlimit_mb", "heap_alloc_mb", "num_gc", "last_gc_pause_us"} {
		if _, ok := got[k]; !ok {
			t.Errorf("runtime var lacks %q: %v", k, got)
		}
	}
	if got["goroutines"].(float64) < 1 {
		t.Errorf("goroutines = %v", got["goroutines"])
	}
}

// TestHistogramPercentiles (ZL-M7 A13): 98 fast requests and 2 slow ones. The mean barely moves
// (that is why sum/count was not enough), but p99 lands in the slow bucket, and the cumulative
// "≤ 500ms" count is exactly the good events of a latency SLI.
func TestHistogramPercentiles(t *testing.T) {
	h := &Histogram{}
	for range 98 {
		h.Observe(3 * time.Millisecond)
	}
	h.Observe(800 * time.Millisecond)
	h.Observe(900 * time.Millisecond)
	s := h.Snapshot()
	if s.Count != 100 || s.P50 != 5 || s.P99 != 1000 {
		t.Fatalf("snapshot = %+v, want count 100, p50 ≤5ms, p99 ≤1000ms", s)
	}
	if s.LE["500"] != 98 || s.LE["+Inf"] != 100 {
		t.Fatalf("le = %v, want 98 within 500ms of 100", s.LE)
	}
}

// TestObserveFanoutAccumulates: the fan-out latency mean on /debug/vars is sum/count, so every
// observation must raise both by the right amounts.
func TestObserveFanoutAccumulates(t *testing.T) {
	s0, c0 := FanoutMsSum.Value(), FanoutCount.Value()
	ObserveFanout(40 * time.Millisecond)
	ObserveFanout(2 * time.Second)
	if FanoutMsSum.Value()-s0 != 2040 || FanoutCount.Value()-c0 != 2 {
		t.Fatalf("sum +%d count +%d, want +2040 / +2", FanoutMsSum.Value()-s0, FanoutCount.Value()-c0)
	}
}

// TestGaugeReplacesInsteadOfPanicking: a role started twice in one process re-registers its
// gauge; expvar.Publish alone would panic on the duplicate. The var must show the newest value,
// recomputed on every read.
func TestGaugeReplacesInsteadOfPanicking(t *testing.T) {
	Gauge("qa_gauge", func() any { return 1 })
	n := 5
	Gauge("qa_gauge", func() any { return n })
	if got := expvar.Get("qa_gauge").String(); got != "5" {
		t.Fatalf("gauge = %s, want 5", got)
	}
	n = 6
	if got := expvar.Get("qa_gauge").String(); got != "6" {
		t.Fatalf("gauge = %s after change, want 6 (computed per read)", got)
	}
}

// TestReactVarsPublished (react observability): the REACT counters and histograms are on /debug/vars
// under the names the harness and `curl` read.
func TestReactVarsPublished(t *testing.T) {
	ReactAcks.Add("OK", 1)
	ReactRateLimited.Add("device", 1)
	ReactPulls.Add("OK", 1)
	ReactAckLatency.Observe(3 * time.Millisecond)
	ReactPullLatency.Observe(3 * time.Millisecond)
	for _, name := range []string{"react_acks", "react_rate_limited", "react_signals_sent", "react_signals_merged",
		"react_signals_dropped", "react_pulls", "react_pull_bytes", "react_ack_ms", "react_pull_ms"} {
		if expvar.Get(name) == nil {
			t.Errorf("no %q var on /debug/vars", name)
		}
	}
	var snap HistSnapshot
	if err := json.Unmarshal([]byte(expvar.Get("react_ack_ms").String()), &snap); err != nil || snap.Count < 1 {
		t.Errorf("react_ack_ms = %v (%v), want a histogram with a count", expvar.Get("react_ack_ms"), err)
	}
}
